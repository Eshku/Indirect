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
	 * Starts the main game loop.
	 */
	//! move to scheduler
	startLoop() {
		this.scheduler.start()
	}

	/**
	 * Initializes the SystemManager.
	 * 1. Discovers system + kernel files and assigns persistent IDs.
	 * 2. Imports active system files (in systemSchedule order); tasks self-register.
	 * 3. Loads kernel modules, resolves kernel IDs, builds task contexts.
	 * 4. Constructs the Scheduler (which owns the frame loop).
	 */
	async init(engine) {
		this.entityCommandBuffer = entityCommandBuffer

		this.systemTimings = {}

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

		this.app = engine.gameManager.getApp()
		this.renderer = this.app.renderer
		this.ticker = this.app.ticker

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

		// --- Phase 2: Module Loading (in config order) ---
		// Build a name -> { category, moduleName } lookup so we import files in the
		// exact order declared by systemConfig (base execution order) and skip any
		// file not listed (inactive). Import order x in-file declaration order is the
		// deterministic base order consumed by the TaskDependencyResolver.
		const fileLookup = new Map()
		for (const category in systemFileTree) {
			for (const moduleName of systemFileTree[category]) {
				fileLookup.set(moduleName, { category, moduleName })
			}
		}

		const systemModules = new Map()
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
			systemModules.set(entry.moduleName, module)
		}

		const { loadedModules: kernelModules, kernelCode } = await loadAllKernels(kernelFileTree)

		systemRegistry.registerSystemClasses(systemModules) //! dead
		kernelRegistry.registerKernelModules(kernelModules, kernelCode, this.workerManager)

		// System files self-register tasks via ecs.registerTask as a side effect of the
		// import loop above (a "system" file is a container for one or more tasks).
		// Kernels are registered above, so we can now resolve kernel ids and build contexts.
		taskRegistry.finalize()
		this.taskContexts = taskRegistry.buildTaskContexts()

		// Register the execution context buffer for workers.
		this.workerManager.addInitialResource('executionContextSAB', executionContext.getBuffer())

		await this.scheduler.init(engine)
	}

	/**
	 * Finalizes setup right before the game loop starts.
	 *
	 * Broadcast initial per-task context data to the workers.
	 */
	async initAll() {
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
	 * Clears the system timings object. Called by the Scheduler once per frame.
	 */
	clearSystemTimings() {
		this.systemTimings = {}
	}

	/**
	 * Assigns persistent, unique integer IDs to every system and kernel NAME.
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
	 * Retrieves a system instance by its class name.
	 * @param {string} systemName - The class name of the system.
	 * @returns {object | undefined} The system instance, or undefined if not found.
	 */
	getSystem(systemName) {
		return systemRegistry.getSystem(systemName)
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
	 * Retrieves a system instance by its persistent integer ID.
	 * @param {number} systemId - The ID of the system.
	 * @returns {object | undefined} The system instance.
	 */
	getSystemById(systemId) {
		const systemName = this.idToSystemName.get(systemId)
		return systemName ? systemRegistry.getSystem(systemName) : undefined
	}

	/**
	 * Records the execution time for a specific part of a system's logic.
	 * This is called by the Scheduler after a job completes.
	 * @param {number | string} systemIdOrName - The ID of the system, or name for pseudo-systems.
	 * @param {number|'total'} jobType - The type of job, from the JOB_TYPE enum or 'total'.
	 * @param {number} duration - The execution time in milliseconds.
	 */
	recordSystemTiming(systemIdOrName, jobType, duration) {
		const timings = this.systemTimings[systemIdOrName] || { update: 0, schedule: 0, process: 0, total: 0 }

		// JOB_TYPE.UPDATE = 0, .KERNEL = 1, .PROCESS = 2. KERNEL is used for schedule() timing.
		const JOB_TYPE_NAMES = { 0: 'update', 1: 'schedule', 2: 'process' }
		const jobTypeName = JOB_TYPE_NAMES[jobType]

		if (jobTypeName) {
			timings[jobTypeName] += duration
		}

		// All valid durations contribute to the system's total time for the frame.
		timings.total += duration
		this.systemTimings[systemIdOrName] = timings
	}

	/**
	 * Destroys the SystemManager and cleans up its resources.
	 */
	destroy() {
		// Then destroy the game loop.
		this.scheduler.destroy()

		systemRegistry.clear()
		kernelRegistry.clear()
	}
}

export const systemManager = new SystemManager()
