import { taskRegistry } from '@managers/SystemManager/TaskRegistry.js'
import { taskDependencyResolver } from '@managers/SystemManager/TaskDependencyResolver.js'
import { singletonRegistry } from '@managers/EntityManager/SingletonRegistry.js'
import {
	getConstantsFor as getConstantsForImpl,
	getConstantsForProperty as getConstantsForPropertyImpl,
} from '@managers/ComponentManager/ComponentConstants.js'
import * as Schema from '@managers/ComponentManager/ComponentSchema.js'
import { reconstruct } from '@managers/ComponentManager/ComponentInterpreter.js'
import { executionContext, CTX_CURRENT_VERSION_OFFSET, CTX_LAST_VERSION_OFFSET } from '@core/ExecutionContext.js'
import { payloadCompiler } from '@managers/SystemManager/PayloadCompiler.js'
import { entityCommandBuffer } from '@managers/SystemManager/EntityCommandBuffer.js'
import { queryManager } from '@managers/QueryManager/QueryManager.js'
import { entityManager, entityStore, MAX_CHUNK_CAPACITY } from '@managers/EntityManager/EntityManager.js'
import { prefabManager } from '@managers/PrefabManager/PrefabManager.js'
import { entityMaskManager } from '@managers/EntityMaskManager/EntityMaskManager.js'
import { componentManager } from '@managers/ComponentManager/ComponentManager.js'
import { systemManager } from '@managers/SystemManager/SystemManager.js'
import { eventManager } from '@managers/EventManager/EventManager.js'

// Get a direct view into the execution context's shared buffer.
// This avoids a function call on every dirty mark, which can be a hot path.
const contextU32View = new Uint32Array(executionContext.getBuffer())

/**
 * Gets a unique, incremented version for an immediate-mode operation.
 * Delegates to the scheduler's global version counter.
 * @private
 */
function _generateImmediateVersion() {
	return systemManager.scheduler.generateImmediateVersion()
}

// --- Task registration and management ---

/**
 * Registers a task definition with the engine's central TaskRegistry.
 * @param {object} config - Task definition.
 * @returns {number} The assigned numeric taskId.
 */
export function registerTask(config) {
	return taskRegistry.registerTask(config)
}

/**
 * Retrieves the numeric taskId for a given task name.
 * @param {string} name - Name of the registered task.
 * @returns {number|undefined} The numeric taskId.
 */
export function getTaskId(name) {
	return taskRegistry.getTaskId(name)
}

/**
 * Retrieves the task descriptor for a given taskId.
 * @param {number} taskId
 * @returns {object|undefined}
 */
export function getTask(taskId) {
	return taskRegistry.getTask(taskId)
}

/**
 * Unregisters a task (used by HMR). Invalidates the cached task DAGs.
 * @param {number} taskId
 */
export function unregisterTask(taskId) {
	taskRegistry.unregisterTask(taskId)
	taskDependencyResolver.invalidate()
}

// --- ECS metadata and registration ---

/**
 * Retrieves an object mapping all registered system names to their numeric IDs.
 */
export function getSystemIDs() {
	return systemManager.getSystemIds()
}

/**
 * Retrieves an object mapping all registered kernel names to their numeric IDs.
 */
export function getKernelIDs() {
	return systemManager.getKernelIds()
}

/**
 * Registers a component schema with the ECS.
 * @param {string} componentName - The name of the component.
 * @param {object} schema - The component's schema object (pure data, no logic).
 */
export function registerComponent(componentName, schema) {
	return componentManager.registerComponent(componentName, schema)
}

/**
 * Bulk-registers multiple component schemas.
 * @param {Array<{name: string, schema: object}>} components - Array of component definitions.
 */
export function registerComponents(components) {
	for (let i = 0; i < components.length; i++) {
		const { name, schema } = components[i]
		componentManager.registerComponent(name, schema)
	}
}

/**
 * Retrieves an object mapping all registered component names to their numeric type IDs.
 */
export function getComponentIDs() {
	return componentManager.getTypeIDs()
}

/**
 * Registers a named singleton entity ID. Systems can later look it up via `getSingleton(name)`.
 * @param {string} name The singleton name (e.g., 'player', 'cursor').
 * @param {bigint} entityId The entity ID to register.
 */
export function registerSingleton(name, entityId) {
	singletonRegistry.register(name, entityId)
}

/**
 * Looks up a registered singleton entity ID by name.
 * @param {string} name The singleton name.
 * @returns {bigint | undefined} The entity ID, or undefined if not registered.
 */
export function getSingleton(name) {
	return singletonRegistry.get(name)
}

/**
 * Returns all registered singletons as a plain object, keyed by name.
 * @returns {Object.<string, bigint>}
 */
export function getSingletons() {
	return singletonRegistry.getAll()
}

/**
 * Checks if a singleton with the given name is registered.
 * @param {string} name The singleton name.
 * @returns {boolean}
 */
export function hasSingleton(name) {
	return singletonRegistry.has(name)
}

/**
 * Unregisters a named singleton.
 * @param {string} name The singleton name.
 */
export function unregisterSingleton(name) {
	singletonRegistry.unregister(name)
}

/**
 * Retrieves the read-only registry of all event channels.
 * @returns {Object.<string, import('../EventManager/EventManager.js').InstantEventChannel>}
 */
export function getEvents() {
	return eventManager.getChannels()
}

/**
 * Retrieves the static constant map (for enums or bitmasks) for a specific component.
 * @param {string|number} componentIdentifier - The component name or typeID.
 * @returns {object | undefined} The read-only constant map, or undefined if not found.
 */
export function getConstantsFor(componentIdentifier) {
	return getConstantsForImpl(componentIdentifier)
}

/**
 * Retrieves the static constant map (for enums or bitmasks) for a specific property of a component.
 * @param {string|number} componentIdentifier - The name or typeID of the component.
 * @param {string} propertyName - The name of the property in the component's schema.
 * @returns {object | undefined} The read-only constant map, or undefined if not found.
 */
export function getConstantsForProperty(componentIdentifier, propertyName) {
	const constants = getConstantsForPropertyImpl(componentIdentifier, propertyName)
	if (constants === undefined) {
		console.warn(`ecs: Could not find constants for property "${propertyName}" on component "${componentIdentifier}".`)
	}
	return constants
}

/**
 * Compiles a component data object or prefab name into a live SoA payload.
 * @param {string|object} source - Component data object or prefab name.
 * @param {object} [options] - Compilation options (count, overrides, excludes).
 * @returns {object} The compiled SoA payload.
 */
export function compile(source, options = {}) {
	return payloadCompiler.compile(source, options)
}

// --- Command Buffer: Fast Path (for existing entities) ---

/**
 * Adds a component to an entity via the deferred command buffer.
 */
export function addComponent(entityId, payload, layer) {
	return entityCommandBuffer.addComponent(entityId, payload, layer)
}

export function addComponents(entityId, payload, layer) {
	return entityCommandBuffer.addComponents(entityId, payload, layer)
}

export function addComponentSilent(entityId, payload, layer) {
	return entityCommandBuffer.addComponentSilent(entityId, payload, layer)
}

export function addComponentsSilent(entityId, payload, layer) {
	return entityCommandBuffer.addComponentsSilent(entityId, payload, layer)
}

export function addComponentsToEntities(entityIds, payload, layer) {
	return entityCommandBuffer.addComponentsToEntities(entityIds, payload, layer)
}

export function addComponentsToEntitiesSilent(entityIds, payload, layer) {
	return entityCommandBuffer.addComponentsToEntitiesSilent(entityIds, payload, layer)
}

/**
 * `setComponent` is an alias for `setComponents` for single-component data setting.
 */
export function setComponent(entityId, payload, layer) {
	return entityCommandBuffer.setComponents(entityId, payload, layer)
}

export function setComponentSilent(entityId, payload, layer) {
	return entityCommandBuffer.setComponentsSilent(entityId, payload, layer)
}

export function setComponentsSilent(entityId, payload, layer) {
	return entityCommandBuffer.setComponentsSilent(entityId, payload, layer)
}

export function setComponents(entityId, payload, layer) {
	return entityCommandBuffer.setComponents(entityId, payload, layer)
}

export function setEntities(entityIds, payload, layer) {
	return entityCommandBuffer.setEntities(entityIds, payload, layer)
}

export function setEntitiesSilent(entityIds, payload, layer) {
	return entityCommandBuffer.setEntitiesSilent(entityIds, payload, layer)
}

export function getCommandCount() {
	return entityCommandBuffer.getCommandCount()
}

export function getCommandCapacity() {
	return entityCommandBuffer.getCommandCapacity()
}

export function removeComponent(entityId, componentTypeId, layer) {
	return entityCommandBuffer.removeComponent(entityId, componentTypeId, layer)
}

export function removeComponentSilent(entityId, componentTypeId, layer) {
	return entityCommandBuffer.removeComponentSilent(entityId, componentTypeId, layer)
}

export function removeComponents(entityId, componentTypeIds, layer) {
	return entityCommandBuffer.removeComponents(entityId, componentTypeIds, layer)
}

export function removeComponentsSilent(entityId, componentTypeIds, layer) {
	return entityCommandBuffer.removeComponentsSilent(entityId, componentTypeIds, layer)
}

export function removeComponentsFromEntities(entityIds, componentTypeIds, layer) {
	return entityCommandBuffer.removeComponentsFromEntities(entityIds, componentTypeIds, layer)
}

export function removeComponentsFromEntitiesSilent(entityIds, componentTypeIds, layer) {
	return entityCommandBuffer.removeComponentsFromEntitiesSilent(entityIds, componentTypeIds, layer)
}

export function destroyEntity(entityId, layer) {
	return entityCommandBuffer.destroyEntity(entityId, layer)
}

export function destroyEntitySilent(entityId, layer) {
	return entityCommandBuffer.destroyEntitySilent(entityId, layer)
}

// --- Enableable Component Pattern Helpers ---

export function enableComponent(chunkId, indexInChunk, componentTypeId) {
	return entityMaskManager.enableComponent(chunkId, indexInChunk, componentTypeId)
}

export function disableComponent(chunkId, indexInChunk, componentTypeId) {
	return entityMaskManager.disableComponent(chunkId, indexInChunk, componentTypeId)
}

export function enableComponentById(entityId, componentTypeId) {
	return entityMaskManager.enableComponentById(entityId, componentTypeId)
}

export function disableComponentById(entityId, componentTypeId) {
	return entityMaskManager.disableComponentById(entityId, componentTypeId)
}

export function createScratchBuffer() {
	return new Uint32Array(MAX_CHUNK_CAPACITY)
}

export function createBuffer(type, length) {
	return componentManager.createBuffer(type, length)
}

export function isComponentEnabled(chunkId, indexInChunk, componentTypeId) {
	return entityMaskManager.isComponentEnabled(chunkId, indexInChunk, componentTypeId)
}

export function getEnabled(chunkId, componentTypeId, outBuffer) {
	return entityMaskManager.getEnabled(chunkId, componentTypeId, outBuffer)
}

export function getIndicesFromMask(maskId, chunkId, outBuffer) {
	return entityMaskManager.getIndicesFromMask(maskId, chunkId, outBuffer)
}

export function getMaskId(name) {
	return entityMaskManager.getMaskIdByName(name)
}

export function setBit(maskId, chunkId, indexInChunk) {
	return entityMaskManager.setBit(maskId, chunkId, indexInChunk)
}

export function clearBit(maskId, chunkId, indexInChunk) {
	return entityMaskManager.clearBit(maskId, chunkId, indexInChunk)
}

export function isBitSet(maskId, chunkId, indexInChunk) {
	return entityMaskManager.isBitSet(maskId, chunkId, indexInChunk)
}

// --- Dirty Tracking Component Pattern Helpers ---

export function markComponentDirty(chunkId, componentTypeId) {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markComponentDirty(chunkId, componentTypeId, version)
}

export function markEntityDirty(chunkId, indexInChunk, componentTypeId) {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntityDirty(chunkId, indexInChunk, componentTypeId, version)
}

export function markEntityDirtyById(entityId, componentTypeId) {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntityDirtyById(entityId, componentTypeId, version)
}

export function markEntitiesDirty(chunkId, indexInChunk, componentTypeIds) {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntitiesDirty(chunkId, indexInChunk, componentTypeIds, version)
}

export function markEntitiesDirtyById(entityId, componentTypeIds) {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntitiesDirtyById(entityId, componentTypeIds, version)
}

export function getDirty(chunkId, componentTypeId, outBuffer) {
	const lastVersion = contextU32View[CTX_LAST_VERSION_OFFSET]
	const currentVersion = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	return entityManager.getDirty(chunkId, componentTypeId, lastVersion, currentVersion, outBuffer)
}

export function getDirtyEnabled(chunkId, componentTypeId, maskId, outBuffer) {
	const lastVersion = contextU32View[CTX_LAST_VERSION_OFFSET]
	return entityManager.getDirtyEnabledIndices(chunkId, componentTypeId, maskId, lastVersion, outBuffer)
}

export function getDirtyById(entityId, componentTypeId) {
	const lastVersion = contextU32View[CTX_LAST_VERSION_OFFSET]
	return entityManager.getDirtyById(entityId, componentTypeId, lastVersion)
}

export function isComponentEnabledById(entityId, componentTypeId) {
	return entityManager.isComponentEnabledById(entityId, componentTypeId)
}

// --- Command Buffer: Bulk & Other ---
//! might be moved into ecs.commands later.

export function destroyByQuery(query, layer) {
	return entityCommandBuffer.destroyByQuery(query, layer)
}

export function destroyEntitiesInChunk(chunkId, layer) {
	return entityCommandBuffer.destroyEntitiesInChunk(chunkId, layer)
}

/**
 * Creates one entity immediately from a source: a pre-compiled SoA payload, a prefab name (string),
 * or a component data object. Compiles the source if needed, then creates the entity synchronously.
 * @param {string|object} source - A prefab name, component data object, or pre-compiled SoA payload.
 * @param {object} [overrides={}] Overrides applied when source is a prefab name or component object.
 * @returns {bigint} The created entity ID.
 */
export function instantiate(source, overrides = {}) {
	const v = systemManager.scheduler ? systemManager.scheduler.generateImmediateVersion() : 1
	return entityManager.createEntityFromSource(source, v, overrides)
}

/**
 * Creates one entity immediately from a source, silently (no dirty tracking, no state mask updates).
 * @param {string|object} source - A prefab name, component data object, or pre-compiled SoA payload.
 * @param {object} [overrides={}] Overrides applied when source is a prefab name or component object.
 * @returns {bigint} The created entity ID.
 */
export function instantiateSilent(source, overrides = {}) {
	const v = systemManager.scheduler ? systemManager.scheduler.generateImmediateVersion() : 1
	return entityManager.createEntityFromSourceSilent(source, v, overrides)
}

/**
 * Creates N entities immediately from a source: a pre-compiled SoA payload, a prefab name (string),
 * or a component data object. Compiles the source if needed, then creates all entities synchronously
 * in one bulk allocation + bulk data copy.
 * @param {string|object} source - A prefab name, component data object, or pre-compiled SoA payload.
 * @param {number} [count=1] The number of entities to create from the source.
 * @param {object} [overrides={}] Overrides applied when source is a prefab name or component object.
 * @returns {bigint} The first created entity ID.
 */
export function instantiateEntities(source, count = 1, overrides = {}) {
	const v = systemManager.scheduler ? systemManager.scheduler.generateImmediateVersion() : 1
	return entityManager.createEntitiesFromSource(source, count, v, overrides)
}

/**
 * Creates N entities immediately from a source, silently (no dirty tracking, no state mask updates).
 * @param {string|object} source - A prefab name, component data object, or pre-compiled SoA payload.
 * @param {number} [count=1] The number of entities to create from the source.
 * @param {object} [overrides={}] Overrides applied when source is a prefab name or component object.
 * @returns {bigint} The first created entity ID.
 */
export function instantiateEntitiesSilent(source, count = 1, overrides = {}) {
	const v = systemManager.scheduler ? systemManager.scheduler.generateImmediateVersion() : 1
	return entityManager.createEntitiesFromSourceSilent(source, count, v, overrides)
}

/**
 * Creates one or more entities from a pre-compiled SoA payload via the deferred command buffer.
 * Alias for `createEntity`, kept for naming consistency with the immediate-mode `createEntity` API.
 * @param {object} payload The compiled SoA payload.
 * @param {number} [count=1] The number of entities to instantiate from the payload.
 * @param {number} [layer=0] The sorting layer.
 * @returns {bigint | undefined} The first placeholder ID in the batch, or undefined if count is 0.
 */
export function createEntity(payload, count = 1, layer) {
	return entityCommandBuffer.create(payload, count, layer)
}

/**
 * Creates one or more entities from a pre-compiled SoA payload silently (no dirty tracking).
 * Alias for `createEntitySilent`.
 * @param {object} payload The compiled SoA payload.
 * @param {number} [count=1] The number of entities to instantiate from the payload.
 * @param {number} [layer=0] The sorting layer.
 * @returns {bigint | undefined} The first placeholder ID in the batch, or undefined if count is 0.
 */
export function createEntitySilent(payload, count = 1, layer) {
	return entityCommandBuffer.createSilent(payload, count, layer)
}

// --- Query-related helpers ---

export function getComponentData(chunkId, componentTypeId) {
	return entityStore.chunkComponentData[chunkId][componentTypeId]
}

export function getChunkSize(chunkId) {
	return entityStore.chunkSizes[chunkId]
}

export function getEntities(chunkId) {
	return entityStore.chunkComponentData[chunkId].entities
}

export function getComponentTypeIDsForArchetype(archetypeId) {
	return entityManager.getComponentTypeIDsForArchetypeAlloc(archetypeId)
}

// --- Query ---

export function getQuery(options) {
	return queryManager.getQuery(options)
}

// --- Entity manager ---

export function getEntityLocation(entityId, out) {
	return entityManager.getEntityLocation(entityId, out)
}

export function getEntityChunkId(entityId) {
	return entityManager.getEntityChunkId(entityId)
}

export function getEntityIndexInChunk(entityId) {
	return entityManager.getEntityIndexInChunk(entityId)
}

// --- Command buffer flush ---

/**
 * Flushes the entity command buffer, applying all deferred structural and data changes.
 * This is a runtime sync point: developers may call it to define their own synchronization boundaries.
 * @param {number} [version] - The version to timestamp the changes with. Defaults to the scheduler's global version.
 */
export function flush(version) {
	if (!systemManager) {
		throw new Error('ecs.flush called before ECS was initialized.')
	}
	const v = version ?? (systemManager.gameLoop ? systemManager.gameLoop.globalVersion : 0)
	systemManager.commandBufferExecutor.flush(systemManager.entityCommandBuffer, v)
	systemManager.workerManager.broadcastDeltas()
}

/**
 * Full world reset. Legitimate runtime functionality (e.g., returning to the menu / restarting a level).
 * Clears the state of all managers that hold world data.
 */
export function destroyAll() {
	entityManager.destroyAll()
	entityMaskManager.clear()
	singletonRegistry.clear()
}

/**
 * Preloads prefab data into the prefab manager cache.
 * Delegates to prefabManager.preload.
 * @param {string[]} prefabNames - Array of prefab names to preload.
 */
export function preloadPrefabs(prefabNames = []) {
	return prefabManager.preload(prefabNames)
}

// --- Type-ID lookup ---

/**
 * Resolves a component type ID by its string name.
 * @param {string} name - The component name (case-insensitive).
 * @returns {number|undefined} The numeric type ID, or undefined if not registered.
 */
export function getComponentTypeIDByName(name) {
	return componentManager.getComponentTypeIDByName(name)
}

/**
 * Retrieves a cached, pre-compiled object of a component's default values.
 * This is used to get default values without creating a new object every time.
 * The instance is created once per component type and cached globally.
 * @param {number} typeID - The component type ID.
 * @returns {object|undefined} The cached object of compiled default values.
 */
export function getCompiledDefaults(typeID) {
	return componentManager.getCompiledDefaults(typeID)
}

// --- Immediate-mode string-based methods (Immediate suffix) ---

/**
 * Adds a component to an entity immediately, using a string component name.
 * Immediate-mode convenience method; not for use in game loops.
 * @param {bigint} entityId The entity to modify.
 * @param {string} componentName The component name (case-insensitive).
 * @param {object} [data={}] Component data.
 * @returns {boolean} True if the component was added.
 */
export function addComponentImmediate(entityId, componentName, data = {}) {
	const componentTypeId = componentManager.getComponentTypeIDByName(componentName)
	if (componentTypeId === undefined) return false
	const componentObject = { [componentName]: data }
	const payload = payloadCompiler.compile(componentObject)
	const version = _generateImmediateVersion()
	return entityManager.addComponent(entityId, payload, version)
}

/**
 * Removes a component from an entity immediately, using a string component name.
 * @param {bigint} entityId The entity to modify.
 * @param {string} componentName The component name (case-insensitive).
 * @returns {boolean} True if the component was removed.
 */
export function removeComponentImmediate(entityId, componentName) {
	const componentTypeId = componentManager.getComponentTypeIDByName(componentName)
	if (componentTypeId === undefined) return false
	return entityManager.removeComponent(entityId, componentTypeId, _generateImmediateVersion())
}

/**
 * Sets the data for a single component on an entity immediately, using a string component name.
 * @param {bigint} entityId The entity to modify.
 * @param {string} componentName The component name (case-insensitive).
 * @param {object} [data={}] Component data.
 * @returns {boolean}
 */
export function setComponentImmediate(entityId, componentName, data = {}) {
	return setComponentsImmediate(entityId, { [componentName]: data })
}

/**
 * Sets the data for multiple components on an entity immediately, using string component names.
 * @param {bigint} entityId The entity to modify.
 * @param {object} componentsInput Component data keyed by component name.
 * @returns {boolean}
 */
export function setComponentsImmediate(entityId, componentsInput) {
	const payload = payloadCompiler.compile(componentsInput)
	const version = _generateImmediateVersion()
	return entityManager.setComponentsDataImmediate(entityId, payload, version)
}

/**
 * Sets the data for multiple components on an entity immediately, silently (no dirty tracking).
 * @param {bigint} entityId The entity to modify.
 * @param {object} componentsInput Component data keyed by component name.
 * @returns {boolean}
 */
export function setComponentsSilentImmediate(entityId, componentsInput) {
	const payload = payloadCompiler.compile(componentsInput)
	const version = _generateImmediateVersion()
	return entityManager.setComponentsDataImmediateSilent(entityId, payload, version)
}

/**
 * Gets a component's data from an entity immediately, using a string component name.
 * @param {bigint} entityId The entity to read from.
 * @param {string} componentName The component name (case-insensitive).
 * @returns {object|undefined} The component data, or undefined if not found.
 */
export function getComponentByName(entityId, componentName) {
	const componentTypeId = componentManager.getComponentTypeIDByName(componentName)

	if (componentTypeId === undefined) {
		console.warn(`[ecs.getComponentByName] Unknown component name: "${componentName}"`)
		return undefined
	}

	const location = {}
	if (!entityManager.getEntityLocation(entityId, location)) {
		console.error(`[ecs.getComponentByName] Could not find location for entity ${entityId}. Is it active?`)
		return undefined
	}

	const { chunkId, indexInChunk } = location

	const rawData = {}
	const info = Schema.componentInfo[componentTypeId]
	const componentArrays = entityStore.chunkComponentData[chunkId][componentTypeId]
	if (!componentArrays) {
		console.error(
			`[ecs.getComponentByName] Data integrity error: Entity ${entityId} in chunk ${chunkId} (archetype ${location.archetypeId}) does not have component data for ${componentName} (ID: ${componentTypeId}).`,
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
 * Checks if an entity has a component immediately, using a string component name.
 * @param {bigint} entityId The entity to check.
 * @param {string} componentName The component name (case-insensitive).
 * @returns {boolean}
 */
export function hasComponentByName(entityId, componentName) {
	const componentTypeId = componentManager.getComponentTypeIDByName(componentName)
	if (componentTypeId === undefined) return false
	if (!entityManager.isEntityActive(entityId)) return false
	const archetypeId = entityManager.getArchetypeForEntity(entityId)
	return archetypeId !== undefined ? entityManager.archetypeHasComponent(archetypeId, componentTypeId) : false
}

/**
 * Checks if an entity has a component immediately, by component type ID.
 * @param {bigint} entityId The entity to check.
 * @param {number} componentTypeId The numeric component type ID.
 * @returns {boolean}
 */
export function hasComponent(entityId, componentTypeId) {
	if (!entityManager.isEntityActive(entityId)) return false
	const archetypeId = entityManager.getArchetypeForEntity(entityId)
	return archetypeId !== undefined ? entityManager.archetypeHasComponent(archetypeId, componentTypeId) : false
}

/**
 * Creates an entity immediately from a component data object keyed by string component names.
 * Empty input creates a bare entity (no components), consistent with the non-empty path.
 * @param {object} [componentsInput={}] Component data keyed by component name.
 * @returns {bigint} The created entity ID.
 */
export function createEntityImmediate(componentsInput = {}) {
	const payload = payloadCompiler.compile(componentsInput)
	payload.count = 1
	const version = _generateImmediateVersion()
	return entityManager.createEntityFromSoaPayload(payload, version)
}

/**
 * Creates an entity immediately from a component data object, silently (no reactivity).
 * Empty input creates a bare entity (no components), consistent with the non-empty path.
 * @param {object} [componentsInput={}] Component data keyed by component name.
 * @returns {bigint} The created entity ID.
 */
export function createEntitySilentImmediate(componentsInput = {}) {
	const payload = payloadCompiler.compile(componentsInput)
	payload.count = 1
	const version = _generateImmediateVersion()
	return entityManager.createEntityFromSoaPayloadSilent(payload, version)
}

/**
 * Destroys an entity immediately.
 * @param {bigint} entityId The entity to destroy.
 * @returns {boolean}
 */
export function destroyEntityImmediate(entityId) {
	return entityManager.destroyEntity(entityId)
}

// --- debug methods---

/**
 * Returns a debug-friendly object for inspecting an entity's state.
 * Intended for debugging and console interaction, not performance-critical code.
 * @param {bigint} entityID
 * @returns {object | null}
 */
export function viewEntity(entityID) {
	if (!isEntityActive(entityID)) {
		console.warn(`ecs.viewEntity: Cannot view inactive entity ID: ${entityID}`)
		return null
	}

	const archetypeId = entityManager.getArchetypeForEntity(entityID)
	const components =
		archetypeId !== undefined ? [...componentManager.getComponentNamesForArchetype(archetypeId)].sort() : []

	const data = {}
	for (const componentName of components) {
		data[componentName] = getComponentByName(entityID, componentName)
	}

	return {
		id: entityID,
		archetypeId: archetypeId,
		data: data,
	}
}

/**
 * Returns the current number of active entities.
 * Slow-path debug utility; allocates on each call.
 * @returns {number}
 */
export function getEntityCount() {
	return entityStore.entityVersion.filter(v => v !== undefined).length
}

/**
 * Checks if an entity is active.
 * @param {bigint} entityId
 * @returns {boolean}
 */
export function isEntityActive(entityId) {
	return entityManager.isEntityActive(entityId)
}
