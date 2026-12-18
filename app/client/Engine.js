// Define the explicit initialization order of managers.
// This order is crucial due to dependencies between managers.
const MANAGER_INIT_ORDER = [
	'LayerManager',
	'PhysicsManager',
	'GameManager',
	'AssetManager',

	// These depend on a fully initialized ECS.
	`WorkerManager`,

	'ComponentManager',
	'PayloadCompiler',
	'EntityManager',
	'QueryManager',
	'EntityMaskManager', // must run after component manager fills data.
	'PrefabManager',
	'EventManager',

	'SystemManager',

	'UiManager',
	'InputManager',

	// Auxiliary managers for features like serialization and testing.
	'TestManager',
]

const { toCamelCase } = await import('@core/utils/stringUtils.js')
const { SpatialHashGrid } = await import('@core/DataStructures/SpatialHashGrid.js')
const ecs = await import('@core/ecs.js') 
//! move to init if there is ever circular dependency issue potential.
//! ideally should not be.

export class Engine {
	constructor() {
		/** @type {Map<string, object>} */
		this.managers = new Map()
		this._cachedManagersObject = null
	}

	/**
	 * Initializes all managers in a specific order.
	 */
	async init() {
		//Load all manager modules and get their instances.
		const loadedManagers = await this.loadAllManagers()

		// Register all the loaded managers.
		this.registerManagers(loadedManagers)

		// Initialize the registered managers in the correct order.
		await this.initializeManagers()

		// Expose the full ecs module namespace on window for console/dev access.
		// gated behind dev flag in the future.
		window.ECS = ecs
	}

	/**
	 * Retrieves a manager instance by its class name.
	 * @param {string} className - The class name of the manager to retrieve (e.g., 'ComponentManager').
	 * @returns {object | undefined} The manager instance, or undefined if not found.
	 */
	getManager(className) {
		const instance = this.managers.get(className)
		return instance
	}

	/**
	 * Retrieves all manager instances as an object, keyed by their class names.
	 * Useful for destructuring multiple managers in one line.
	 * @returns {Object.<string, object>} An object containing all manager instances,
	 *                                    with keys in camelCase (e.g., `assetManager`).
	 */
	getManagers() {
		if (this._cachedManagersObject) {
			return this._cachedManagersObject
		}
		const result = {}
		for (const [className, instance] of this.managers.entries()) {
			result[toCamelCase(className)] = instance
		}
		this._cachedManagersObject = Object.freeze(result)
		return this._cachedManagersObject
	}

	/**
	 * Registers all loaded manager instances.
	 * This populates the `managers` map and attaches instances to `this` for DI.
	 * @param {Map<string, object>} loadedManagers - A map of loaded manager instances.
	 * @public
	 */
	registerManagers(loadedManagers) {
		for (const [className, instance] of loadedManagers.entries()) {
			const instanceName = toCamelCase(className)
			// For dependency injection via theManager.someManager
			this[instanceName] = instance
			this.managers.set(className, instance)
		}
		// Invalidate the cache if managers are ever re-registered.
		this._cachedManagersObject = null
	}

	/**
	 * Returns a cached main-thread SpatialHashGrid instance.
	 * Systems can use this instead of manually fetching SABs from PhysicsManager.
	 * @returns {SpatialHashGrid}
	 */
	getSpatialHashGrid() {
		if (!this._spatialHashGrid) {
			const physicsManager = this.getManager('PhysicsManager')
			const sabs = physicsManager.getSpatialHashGridSABs()
			this._spatialHashGrid = SpatialHashGrid.getSpatialHashGrid(sabs)
		}
		return this._spatialHashGrid
	}

	/**
	 * Calls the `init` method on all instantiated managers in `MANAGER_INIT_ORDER`.
	 * @public
	 */
	async initializeManagers() {
		for (const className of MANAGER_INIT_ORDER) {
			const instance = this.managers.get(className)

			if (instance) {
				//console.log(instance)
				await instance?.init(this)
				//console.log(`Instance ${instance.constructor.name} initialized`)
			} else {
				const errorMsg = `Engine: Critical manager "${className}" from MANAGER_INIT_ORDER was not found for initialization. Halting.`
				console.error(errorMsg)
				throw new Error(errorMsg)
			}
		}
	}

	async loadAllManagers() {
		const loadedManagers = new Map()

		const { payloadCompiler } = await import(`@managers/SystemManager/PayloadCompiler.js`)
		loadedManagers.set('PayloadCompiler', payloadCompiler)

		const { componentManager } = await import('@managers/ComponentManager/ComponentManager.js')
		loadedManagers.set('ComponentManager', componentManager)

		const { entityManager } = await import('@managers/EntityManager/EntityManager.js')
		loadedManagers.set('EntityManager', entityManager)

		const { queryManager } = await import('@managers/QueryManager/QueryManager.js')
		loadedManagers.set('QueryManager', queryManager)

		const { prefabManager } = await import('@managers/PrefabManager/PrefabManager.js')
		loadedManagers.set('PrefabManager', prefabManager)

		const { systemManager } = await import('@managers/SystemManager/SystemManager.js')
		loadedManagers.set('SystemManager', systemManager)

		loadedManagers.set('ecs', ecs) //! remove from there at some point.

		const { layerManager } = await import('@managers/LayerManager/LayerManager.js')
		loadedManagers.set('LayerManager', layerManager)

		const { gameManager } = await import('@managers/GameManager/GameManager.js')
		loadedManagers.set('GameManager', gameManager)

		const { assetManager } = await import('@managers/AssetManager/AssetManager.js')
		loadedManagers.set('AssetManager', assetManager)

		const { uiManager } = await import('@managers/UiManager/UiManager.js')
		loadedManagers.set('UiManager', uiManager)

		const { inputManager } = await import('@managers/InputManager/InputManager.js')
		loadedManagers.set('InputManager', inputManager)

		const { testManager } = await import('@managers/TestManager/TestManager.js')
		loadedManagers.set('TestManager', testManager)

		const { workerManager } = await import('@managers/WorkerManager/WorkerManager.js')
		loadedManagers.set('WorkerManager', workerManager)

		const { physicsManager } = await import('@managers/PhysicsManager/PhysicsManager.js')
		loadedManagers.set('PhysicsManager', physicsManager)

		const { entityMaskManager } = await import('@managers/EntityMaskManager/EntityMaskManager.js')
		loadedManagers.set('EntityMaskManager', entityMaskManager)

		const { eventManager } = await import('@managers/EventManager/EventManager.js')
		loadedManagers.set('EventManager', eventManager)

		return loadedManagers
	}
}

export const engine = new Engine()
