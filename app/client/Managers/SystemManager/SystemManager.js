const { Scheduler } = await import(`./Scheduler.js`)
import { loadAllKernels } from './kernelLoader.js'
import { kernelRegistry } from './KernelRegistry.js'
import { systemRegistry } from './SystemRegistry.js'
import { taskRegistry } from './TaskRegistry.js'

import { toCamelCase } from '../../Core/utils/stringUtils.js'
import { flatten } from '../../Core/utils/arrayUtils.js'

import { systemSchedule } from './systemConfig.js'
import { entityCommandBuffer } from './EntityCommandBuffer.js'
import { CommandBufferExecutor } from './CommandBufferExecutor.js'

import { executionContext } from '@core/ExecutionContext.js'

/**
 * Manages systems.
 *
 * System files under `app/client/Systems/**` self-register tasks via `ecs.registerTask`
 * as a side effect of being imported. `SystemManager` loads the active files listed in
 * `systemConfig.systemSchedule`, finalizes the task registry, builds per-task contexts,
 * and constructs the Scheduler which now owns the frame loop.
 *
 * The legacy class-based system path (system classes, updateGroups, per-system
 * frequency, systemMetadataCache, etc.) has been removed. All work runs through tasks.
 */
export class SystemManager {
	/**
	 * Initializes the SystemManager.
	 * 1. Discovers system + kernel files and assigns persistent IDs.
	 * 2. Imports active system files (in systemSchedule order); tasks self-register.
	 * 3. Loads kernel modules, resolves kernel IDs, builds task contexts.
	 * 4. Constructs the Scheduler (which owns the frame loop).
	 */
	async init(engine) {
		this.entityCommandBuffer = entityCommandBuffer

		// --- Persistent System ID Mapping ---
		this.systemIdCounter = 0
		this.systemNameToId = new Map()
		this.idToSystemName = new Map()

		this.scheduler = new Scheduler()
		// Backward-compat alias: the Scheduler now owns the frame loop (and `globalVersion`).
		// Kept so external readers like `ecs.systemManager.gameLoop.globalVersion` keep working.
		this.gameLoop = this.scheduler

		this.entityManager = engine.entityManager
		this.componentManager = engine.componentManager
		this.queryManager = engine.queryManager
		this.prefabManager = engine.prefabManager
		this.workerManager = engine.workerManager
		this.entityMaskManager = engine.entityMaskManager

		this.entityCommandBuffer.init(engine)

		this.commandBufferExecutor = new CommandBufferExecutor(this.entityManager, this.entityMaskManager)

		// --- Phase 1: Discovery & ID Assignment (No Imports) ---
		const [systemFileTree, kernelFileTree] = await Promise.all([
			window.electronAPI.getSystemTree(),
			window.electronAPI.getKernelTree(),
		])

		const systemNames = Object.values(systemFileTree).flat()
		const kernelFileNames = kernelFileTree || []
		const kernelNames = kernelFileNames.map(fileName => toCamelCase(fileName.replace('.js', '')))

		this._assignAllIdsFromNames(systemNames, kernelNames)
		this._createIdObjects()

		// Cache system file tree for Phase 2 imports in initAll().
		this._systemFileTree = systemFileTree

		// Load kernels (independent of system imports, can run in init).
		const { loadedModules: kernelModules, kernelCode } = await loadAllKernels(kernelFileTree)
		kernelRegistry.registerKernelModules(kernelModules, kernelCode, this.workerManager)

		// Register the execution context buffer for workers.
		this.workerManager.addInitialResource('executionContextSAB', executionContext.getBuffer())

		await this.scheduler.init(engine)
	}

	/**
	 * Finalizes setup right before the game loop starts.
	 *
	 * Imports active system modules (now that singletons are registered), finalizes the
	 * task registry, builds per-task contexts, and broadcasts initial context data to workers.
	 */
	async initAll() {
		// --- Phase 2: Module Loading (in config order) ---
		// Build a name -> { category, moduleName } lookup so we import files in the
		// exact order declared by systemConfig (base execution order) and skip any
		// file not listed (inactive). Import order x in-file declaration order is the
		// deterministic base order consumed by the TaskDependencyResolver.
		const systemFileTree = this._systemFileTree ?? (await window.electronAPI.getSystemTree())
		const fileLookup = new Map()
		for (const category in systemFileTree) {
			for (const moduleName of systemFileTree[category]) {
				fileLookup.set(moduleName, { category, moduleName })
			}
		}

		const activeSystems = flatten(systemSchedule)
		for (const activeName of activeSystems) {
			const entry = fileLookup.get(activeName)
			if (!entry) {
				console.warn(
					`[SystemManager] systemConfig lists "${activeName}" but no such system file exists on disk. Skipping.`,
				)
				continue
			}
			const modulePath = `@systems/${entry.category}/${entry.moduleName}.js`
			const module = await import(modulePath)
			systemRegistry.registerSystemModule(entry.moduleName, module)
		}

		// System files self-register tasks via ecs.registerTask as a side effect of the
		// import loop above. Now that all modules are loaded, finalize the registry.
		taskRegistry.finalize()
		this.taskContexts = taskRegistry.buildTaskContexts()

		// Pre-allocate per-frame task timing objects for all known task IDs so the
		// Scheduler's record path is zero-allocation.
		this.scheduler.initTaskTimings(taskRegistry.nextTaskId - 1)

		// Send the initial, static per-task context data to the workers.
		this.workerManager.broadcastInitialTaskContexts()
	}

	/**
	 * Retrieves an object mapping all registered system names to their numeric IDs.
	 * @returns {Object.<string, number>} An object mapping system names to their IDs.
	 */
	getSystemIds() {
		return this._systemIdObject
	}

	/**
	 * Retrieves the flat, per-task context map: { [taskId]: contextObject }.
	 * @returns {Object.<number, object>}
	 */
	getTaskContexts() {
		return this.taskContexts
	}

	/**
	 * Retrieves an object mapping all registered kernel names to their numeric IDs.
	 * @returns {Object.<string, number>} An object mapping kernel names to their IDs.
	 */
	getKernelIds() {
		return kernelRegistry.getKernelIds() // Delegate to the registry
	}

	/**
	 * Creates the final, frozen objects for ID access.
	 * This is called after all IDs have been assigned from filenames.
	 * @private
	 */
	_createIdObjects() {
		this._systemIdObject = Object.fromEntries(this.systemNameToId)
		this.workerManager.addInitialResource('systemIdMap', this._systemIdObject)

		// Also trigger the creation in the kernel registry
		kernelRegistry.setKernelIdObject()
	}

	/**
	 * Retrieves the current per-frame task timing map from the Scheduler.
	 * Keyed by numeric task ID -> { [JOB_TYPE.MAIN]: number, [JOB_TYPE.KERNEL]: number, total: number }.
	 * @returns {{ [taskId: number]: { main: number, kernel: number, total: number } }}
	 */
	getTaskTimings() {
		return this.scheduler.getTaskTimings()
	}

	/**
	 * Retrieves an object mapping all registered system names to their numeric IDs.
	 * @param {string[]} systemNames
	 * @param {string[]} kernelNames
	 * @private
	 */
	_assignAllIdsFromNames(systemNames, kernelNames) {
		this.systemIdCounter = 0
		this.systemNameToId.clear()
		this.idToSystemName.clear()
		for (const systemName of systemNames) {
			this._assignSystemId(systemName)
		}

		for (const kernelName of kernelNames) {
			kernelRegistry.assignKernelId(kernelName)
		}
	}

	/**
	 * Assigns a persistent, unique integer ID to a system name if it doesn't have one.
	 * @param {string} systemName - The name of the system.
	 * @private
	 */
	_assignSystemId(systemName) {
		if (!this.systemNameToId.has(systemName)) {
			const id = this.systemIdCounter++
			this.systemNameToId.set(systemName, id)
			this.idToSystemName.set(id, systemName)
		}
	}

	/**
	 * Retrieves the persistent integer ID for a given system name.
	 * @param {string} systemName - The class name of the system.
	 * @returns {number | undefined} The system's ID.
	 */
	getSystemId(systemName) {
		return this.systemNameToId.get(systemName)
	}

	/**
	 * Retrieves the system name for a given persistent integer ID.
	 * @param {number} systemId - The ID of the system.
	 * @returns {string | undefined} The system's class name.
	 */
	getSystemNameById(systemId) {
		return this.idToSystemName.get(systemId)
	}

	/**
	 * Retrieves a loaded system module by name.
	 * @param {string} systemName - The system name.
	 * @returns {object | undefined} The loaded module, or undefined if not loaded.
	 */
	getSystem(systemName) {
		return systemRegistry.getSystemModule(systemName)
	}

	/**
	 * Retrieves a loaded system module by its persistent integer ID.
	 * @param {number} systemId - The ID of the system.
	 * @returns {object | undefined} The loaded module, or undefined if not loaded.
	 */
	getSystemById(systemId) {
		const systemName = this.idToSystemName.get(systemId)
		return systemName ? systemRegistry.getSystemModule(systemName) : undefined
	}

	/**
	 * Destroys the SystemManager and cleans up its resources.
	 */
	destroy() {
		this.scheduler.destroy()

		systemRegistry.clear()
		kernelRegistry.clear()
	}
}

export const systemManager = new SystemManager()
