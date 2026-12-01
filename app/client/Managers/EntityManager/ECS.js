import * as Schema from '../ComponentManager/ComponentSchema.js'
import { taskRegistry } from '../SystemManager/TaskRegistry.js'
import { taskDependencyResolver } from '../SystemManager/TaskDependencyResolver.js'

const { entityStore } = await import(`@managers/EntityManager/EntityManager.js`)
const { reconstruct } = await import(`@managers/ComponentManager/ComponentInterpreter.js`)
const { getConstantsFor, getConstantsForProperty } = await import(`@managers/ComponentManager/ComponentConstants.js`)

/**
 * The central, immediate-mode public API for the entire ECS.
 * This class provides a clean, high-level interface for interacting with the ECS
 * from outside of a system's update loop (e.g., for setup, one-off events, or testing).
 *
 * It is the user-facing "World" object for the engine.
 */
export class ECS {
	/**
	 * Initializes the core ECS managers in the correct dependency order.
	 * This method is called by engine during the engine's startup sequence.
	 * @param {import('../../Engine.js').Engine} engine
	 */
	async init(engine) {
		// Initialize our own scoped managers in the correct dependency order.
		this.engine = engine

		this.payloadCompiler = engine.payloadCompiler

		this.componentManager = engine.componentManager
		this.entityManager = engine.entityManager
		this.systemManager = engine.systemManager
		this.prefabManager = engine.prefabManager
		this.entityMaskManager = engine.entityMaskManager
		this.eventManager = engine.eventManager
	}

	/**
	 * Returns a debug-friendly object for inspecting an entity's state.
	 * This is intended for debugging and console interaction, not for performance-critical code.
	 * @param {bigint} entityID The ID of the entity to view.
	 * @returns {object | null} An inspection object, or null if the entity is not active.
	 */
	viewEntity(entityID) {
		if (!this.isEntityActive(entityID)) {
			console.warn(`ECS.viewEntity: Cannot view inactive entity ID: ${entityID}`)
			return null
		}

		const archetypeId = this.entityManager.getArchetypeForEntity(entityID)
		const components =
			archetypeId !== undefined ? [...this.componentManager.getComponentNamesForArchetype(archetypeId)].sort() : []

		const data = {}
		for (const componentName of components) {
			data[componentName] = this.getComponent(entityID, componentName)
		}

		return {
			id: entityID,
			archetypeId: archetypeId,
			data: data,
		}
	}

	/**
	 * Gets the current number of active entities.
	 * @returns {number} The number of active entities.
	 */
	getEntityCount() {
		return entityStore.entityVersion.filter(v => v !== undefined).length
	}

	/**
	 * Creates an entity immediately.
	 */
	createEntity(componentsInput = {}) {
		if (Object.keys(componentsInput).length === 0) {
			return this.entityManager.createEntity() // This doesn't need a tick.
		}

		// Binary path as the command buffer,
		// but executes immediately. This ensures all entity creation is consistent. We use the SoA path for single entity creation as it's the most efficient.
		const payload = this.payloadCompiler.compile(componentsInput)
		payload.count = 1 // Ensure it's a single entity payload
		const version = this._generateImmediateVersion()
		// The entity manager method now handles dirty tracking internally.
		return this.entityManager.createEntityFromSoaPayload(payload, version)
	}

	/**
	 * Creates an entity immediately, without triggering reactivity.
	 */
	createEntitySilent(componentsInput = {}) {
		if (Object.keys(componentsInput).length === 0) {
			return this.entityManager.createEntity() // This is already silent.
		}

		const payload = this.payloadCompiler.compile(componentsInput)
		payload.count = 1
		const version = this._generateImmediateVersion()
		// The entity manager method now handles dirty tracking internally.
		return this.entityManager.createEntityFromSoaPayload(payload, version, true)
	}

	/**
	 */
	destroyEntity(entityId) {
		return this.entityManager.destroyEntity(entityId)
	}

	destroyAll() {
		// This is a full world reset. It must clear the state of all managers
		// that hold world data to ensure true test isolation.
		this.entityManager.destroyAll()
		// Clear all existing mask data. It's the responsibility of the test setup
		// (or a full application reload) to re-initialize state if needed.
		this.entityMaskManager.clear()
	}

	/**
	 * Instantiates an entity from a prefab immediately.
	 */
	instantiate(prefabName, overrides = {}) {
		// Use the compiler to handle prefab logic and all overrides consistently.
		const payload = this.payloadCompiler.compile(prefabName, { overrides })
		const version = this._generateImmediateVersion()
		// The entity manager method now handles dirty tracking internally.
		return this.entityManager.createEntityFromSoaPayload(payload, version)
	}

	/**
	 * Instantiates an entity from a prefab immediately, without triggering reactivity.
	 */
	instantiateSilent(prefabName, overrides = {}) {
		const payload = this.payloadCompiler.compile(prefabName, { overrides })
		const version = this._generateImmediateVersion()
		// Call the silent version of the entity manager method.
		return this.entityManager.createEntityFromSoaPayload(payload, version, true)
	}

	/**
	 */
	isEntityActive(entityId) {
		return this.entityManager.isEntityActive(entityId)
	}

	/**
	 * Adds a component to an entity immediately.
	 */
	addComponent(entityId, componentName, data = {}) {
		// The immediate-mode API is responsible for preparing the data object before
		// calling the compiler. This keeps the compiler "dumber" and focused on its
		// core task of creating SoA payloads from a standard object format.
		const componentObject = { [componentName]: data }
		const payload = this.payloadCompiler.compile(componentObject)
		const version = this._generateImmediateVersion()
		// The entity manager method now handles dirty tracking internally.
		return this.entityManager.addComponent(entityId, payload, version)
	}

	/**
	 * Removes a component from an entity immediately.
	 */
	removeComponent(entityId, componentName) {
		const componentTypeId = Schema.componentNameToTypeID.get(componentName.toLowerCase())
		if (componentTypeId === undefined) return false
		return this.entityManager.removeComponent(entityId, componentTypeId, this._generateImmediateVersion())
	}

	/**
	 * Sets the data for a single component on an entity immediately.
	 * This is a non-structural change and is faster than add/remove.
	 * @param {bigint} entityId The entity to modify.
	 * @param {string} componentName The name of the component.
	 * @param {object} data The new data for the component.
	 * @returns {boolean} True on success.
	 */
	setComponent(entityId, componentName, data = {}) {
		// This is now a convenience wrapper around setComponents.
		return this.setComponents(entityId, { [componentName]: data })
	}

	/**
	 * Sets the data for multiple components on an entity immediately.
	 * @param {bigint} entityId The entity to modify.
	 * @param {object} componentsInput An object of component data, e.g., `{ position: {x:1}, velocity: {x:1} }`.
	 */
	setComponents(entityId, componentsInput) {
		const payload = this.payloadCompiler.compile(componentsInput)
		const version = this._generateImmediateVersion()
		return this.entityManager.setComponentsDataImmediate(entityId, payload, version, false)
	}

	/**
	 * Sets the data for multiple components on an entity immediately, bypassing
	 * dirty tracking and automatic state mask updates.
	 * @param {bigint} entityId The entity to modify.
	 * @param {object} componentsInput An object of component data.
	 */
	setComponentsSilent(entityId, componentsInput) {
		const payload = this.payloadCompiler.compile(componentsInput)
		const version = this._generateImmediateVersion()
		return this.entityManager.setComponentsDataImmediateSilent(entityId, payload, version)
	}

	/**
	 * Gets a component's data from an entity.
	 */
	getComponent(entityId, componentName) {
		const componentTypeId = Schema.componentNameToTypeID.get(componentName.toLowerCase())

		const location = this.entityManager.getEntityLocation(entityId)

		if (!location) {
			console.error(`[ECS.getComponent] Could not find location for entity ${entityId}. Is it active?`)
			return undefined
		}

		const { chunkId, indexInChunk } = location

		const rawData = {}
		const info = Schema.componentInfo[componentTypeId]
		const componentArrays = entityStore.chunkComponentData[chunkId][componentTypeId]
		if (!componentArrays) {
			// This is a critical error. It means we are trying to get a component from an entity
			// that does not have it, according to its archetype. This can happen if getComponent
			// is called on an entity that doesn't have it.
			console.error(
				`[ECS.getComponent] Data integrity error: Entity ${entityId} in chunk ${chunkId} (archetype ${location.archetypeId}) does not have component data for ${componentName} (ID: ${componentTypeId}).`,
			)
			return undefined
		}

		for (const propKey of info.propOrder) {
			const propArray = componentArrays[propKey]
			if (propArray) {
				rawData[propKey] = propArray[indexInChunk]
			}
		}
		const perEntityData = reconstruct(componentTypeId, rawData)

		return perEntityData
	}

	/**
	 * Checks if an entity has a component.
	 */
	hasComponent(entityId, componentName) {
		const componentTypeId = Schema.componentNameToTypeID.get(componentName.toLowerCase())
		if (componentTypeId === undefined) return false
		if (!this.entityManager.isEntityActive(entityId)) return false
		const archetypeId = this.entityManager.getArchetypeForEntity(entityId)
		return archetypeId !== undefined ? this.entityManager.archetypeHasComponent(archetypeId, componentTypeId) : false
	}

	/**
	 * Retrieves the static constant map (for enums or bitmasks) for a specific component.
	 * This is a developer-friendly helper for system initialization.
	 * @param {string|number} componentIdentifier - The component name or typeID.
	 * @returns {object | undefined} The read-only constant map (e.g., `{ STATE: { IDLE: 0, ... } }`), or undefined if not found.
	 */
	getConstantsFor(componentIdentifier) {
		return getConstantsFor(componentIdentifier)
	}

	/**
	 * Retrieves the static constant map (for enums or bitmasks) for a specific property of a component.
	 * This is a developer-friendly helper for system initialization.
	 * @param {string|number} componentIdentifier - The name or typeID of the component.
	 * @param {string} propertyName - The name of the property in the component's schema (e.g., 'flags').
	 * @returns {object | undefined} The read-only constant map (e.g., `{ LEFT: 1, RIGHT: 2, ... }`), or undefined if not found.
	 */
	getConstantsForProperty(componentIdentifier, propertyName) {
		const constants = getConstantsForProperty(componentIdentifier, propertyName)
		if (constants === undefined) {
			console.warn(
				`ECS: Could not find constants for property "${propertyName}" on component "${componentIdentifier}".`,
			)
		}
		return constants
	}

	getEntityLocation(entityId) {
		return this.entityManager.getEntityLocation(entityId)
	}

	/**
	 * Registers a component schema with the ECS.
	 * Delegates to ComponentManager.registerComponent.
	 * @param {string} componentName - The name of the component.
	 * @param {object} schema - The component's schema object (pure data, no logic).
	 */
	registerComponent(componentName, schema) {
		if (!this.componentManager) {
			throw new Error('ECS.registerComponent: ECS not yet initialized. Call this after engine startup.')
		}
		return this.componentManager.registerComponent(componentName, schema)
	}

	/**
	 * Bulk-registers multiple component schemas.
	 * @param {Array<{name: string, schema: object}>} components - Array of component definitions.
	 */
	registerComponents(components) {
		if (!this.componentManager) {
			throw new Error('ECS.registerComponents: ECS not yet initialized. Call this after engine startup.')
		}
		for (let i = 0; i < components.length; i++) {
			const { name, schema } = components[i]
			this.componentManager.registerComponent(name, schema)
		}
	}

	/**
	 * Retrieves an object mapping all registered component names to their numeric type IDs.
	 */
	getComponentIDs() {
		return this.componentManager.getTypeIDs()
	}

	/**
	 * Retrieves an object mapping all registered system names to their numeric IDs.
	 */
	getSystemIDs() {
		return this.systemManager.getSystemIds()
	}

	/**
	 * Retrieves an object mapping all registered kernel names to their numeric IDs.
	 */
	getKernelIDs() {
		return this.systemManager.getKernelIds()
	}
	/**
	 * Registers a task definition with the engine's central TaskRegistry.
	 * @param {object} config - Task definition.
	 * @returns {number} The assigned numeric taskId.
	 */
	registerTask(config) {
		return taskRegistry.registerTask(config)
	}

	/**
	 * Retrieves the numeric taskId for a given task name.
	 * @param {string} name - Name of the registered task.
	 * @returns {number|undefined} The numeric taskId.
	 */
	getTaskId(name) {
		return taskRegistry.getTaskId(name)
	}

	/**
	 * Retrieves the task descriptor for a given taskId.
	 * @param {number} taskId
	 * @returns {object|undefined}
	 */
	getTask(taskId) {
		return taskRegistry.getTask(taskId)
	}

	/**
	 * Unregisters a task (used by HMR). Invalidates the cached task DAGs.
	 * @param {number} taskId
	 */
	unregisterTask(taskId) {
		taskRegistry.unregisterTask(taskId)
		taskDependencyResolver.invalidate()
	}

	/**
	 * Retrieves the read-only registry of all event channels.
	 * This is the primary, type-safe way to access event channels from outside of a system.
	 * @returns {Object.<string, import('../EventManager/EventManager.js').InstantEventChannel>}
	 */
	getEvents() {
		// We access the eventManager via the engine instance, as it is guaranteed to be
		// initialized by the time this method is called.
		return this.eventManager.getChannels()
	}

	/**
	 * A test and debug helper to immediately execute all commands in the global command buffer.
	 * This is equivalent to the `flush()` helper available inside systems.
	 * @param {number} [timestampVersion] - The version to timestamp the changes with. If not provided, it defaults to a new immediate version.
	 */
	executeCommandBuffer(timestampVersion) {
		if (!this.systemManager) {
			throw new Error('ECS.executeCommandBuffer called before ECS was initialized with a SystemManager.')
		}
		// If no version is provided, get a new immediate version.
		const version = timestampVersion ?? this._generateImmediateVersion()

		this.systemManager.commandBufferExecutor.flush(this.systemManager.entityCommandBuffer, version)
		// Broadcast structural changes to workers so they have the latest world state.
		this.systemManager.workerManager.broadcastDeltas()
	}

	/**
	 * Gets a unique, incremented version for an immediate-mode operation.
	 * @private
	 */
	_generateImmediateVersion() {
		const gameLoop = this.systemManager?.gameLoop
		if (!gameLoop) return 1 // Default to version 1 if loop not running

		// Get and immediately increment the global version to create a unique, atomic version for this operation.
		gameLoop.globalVersion++
		return gameLoop.globalVersion
	}
}

export const ecs = new ECS()
window.ECS = ecs
