import { executionContext, CTX_CURRENT_VERSION_OFFSET, CTX_LAST_VERSION_OFFSET } from '@core/ExecutionContext.js'

const { payloadCompiler } = await import('@managers/SystemManager/PayloadCompiler.js')
const { entityCommandBuffer } = await import('@managers/SystemManager/EntityCommandBuffer.js')
const { queryManager } = await import('@managers/QueryManager/QueryManager.js')
const { entityManager } = await import('@managers/EntityManager/EntityManager.js')
const { entityMaskManager } = await import('@managers/EntityMaskManager/EntityMaskManager.js')
const { ecs } = await import('@managers/EntityManager/ECS.js')

const { entityStore, MAX_CHUNK_CAPACITY } = await import('@managers/EntityManager/EntityManager.js')

// Get a direct view into the execution context's shared buffer.
// This avoids a function call on every dirty mark, which can be a hot path.
const contextU32View = new Uint32Array(executionContext.getBuffer())

/**

 * This module is the **source of truth** for the helper methods available inside
 * task functions. In the retired class-based architecture these were injected
 * onto every system instance (`this.compile`, `this.getQuery`, ...). In the
 * Import these helpers directly as named exports:
 *
 *   import { compile, instantiate, getQuery, flush } from '@core/systemAPI.js'
 *
 * Each helper is a thin, honest shortcut over a specialized manager (PayloadCompiler,
 * EntityCommandBuffer, QueryManager, EntityManager, EntityMaskManager). The managers
 * remain the source of truth; this facade exists purely for developer convenience.
 *
 * NOTE: These are main-thread helpers. Parallel kernels use the separate Kernel API
 * (`self.kernel.*`), which mirrors a subset of this surface.
 */

// --- Compiler ---
export const compile = (source, options) => payloadCompiler.compile(source, options)

// --- Command Buffer: Fast Path (for existing entities) ---
export const addComponent = (entityId, payload, layer) => entityCommandBuffer.addComponent(entityId, payload, layer)
export const addComponents = (entityId, payload, layer) => entityCommandBuffer.addComponents(entityId, payload, layer)
export const addComponentSilent = (entityId, payload, layer) =>
	entityCommandBuffer.addComponentSilent(entityId, payload, layer)
export const addComponentsSilent = (entityId, payload, layer) =>
	entityCommandBuffer.addComponentsSilent(entityId, payload, layer)
export const addComponentsToEntities = (entityIds, payload, layer) =>
	entityCommandBuffer.addComponentsToEntities(entityIds, payload, layer)
export const addComponentsToEntitiesSilent = (entityIds, payload, layer) =>
	entityCommandBuffer.addComponentsToEntitiesSilent(entityIds, payload, layer)
// `setComponent` is an alias for `setComponents` for single-component data setting.
export const setComponent = (entityId, payload, layer) => entityCommandBuffer.setComponents(entityId, payload, layer)
export const setComponentSilent = (entityId, payload, layer) =>
	entityCommandBuffer.setComponentsSilent(entityId, payload, layer)
export const setComponentsSilent = (entityId, payload, layer) =>
	entityCommandBuffer.setComponentsSilent(entityId, payload, layer)
export const setComponents = (entityId, payload, layer) => entityCommandBuffer.setComponents(entityId, payload, layer)

export const setEntities = (entityIds, payload, layer) => entityCommandBuffer.setEntities(entityIds, payload, layer)
export const setEntitiesSilent = (entityIds, payload, layer) =>
	entityCommandBuffer.setEntitiesSilent(entityIds, payload, layer)
export const getCommandCount = () => entityCommandBuffer.getCommandCount()
export const getCommandCapacity = () => entityCommandBuffer.getCommandCapacity()

export const removeComponent = (entityId, componentTypeId, layer) =>
	entityCommandBuffer.removeComponent(entityId, componentTypeId, layer)
export const removeComponentSilent = (entityId, componentTypeId, layer) =>
	entityCommandBuffer.removeComponentSilent(entityId, componentTypeId, layer)
export const removeComponents = (entityId, componentTypeIds, layer) =>
	entityCommandBuffer.removeComponents(entityId, componentTypeIds, layer)
export const removeComponentsSilent = (entityId, componentTypeIds, layer) =>
	entityCommandBuffer.removeComponentsSilent(entityId, componentTypeIds, layer)
export const removeComponentsFromEntities = (entityIds, componentTypeIds, layer) =>
	entityCommandBuffer.removeComponentsFromEntities(entityIds, componentTypeIds, layer)
export const removeComponentsFromEntitiesSilent = (entityIds, componentTypeIds, layer) =>
	entityCommandBuffer.removeComponentsFromEntitiesSilent(entityIds, componentTypeIds, layer)

export const destroyEntity = (entityId, layer) => entityCommandBuffer.destroyEntity(entityId, layer)
export const destroyEntitySilent = (entityId, layer) => entityCommandBuffer.destroyEntitySilent(entityId, layer)

// --- Enableable Component Pattern Helpers ---
export const enableComponent = (chunkId, indexInChunk, componentTypeId) =>
	entityMaskManager.enableComponent(chunkId, indexInChunk, componentTypeId)
export const disableComponent = (chunkId, indexInChunk, componentTypeId) =>
	entityMaskManager.disableComponent(chunkId, indexInChunk, componentTypeId)
export const enableComponentById = (entityId, componentTypeId) =>
	entityMaskManager.enableComponentById(entityId, componentTypeId)
export const disableComponentById = (entityId, componentTypeId) =>
	entityMaskManager.disableComponentById(entityId, componentTypeId)
export const createScratchBuffer = () => new Uint32Array(MAX_CHUNK_CAPACITY)
export const isComponentEnabled = (chunkId, indexInChunk, componentTypeId) =>
	entityMaskManager.isComponentEnabled(chunkId, indexInChunk, componentTypeId)
export const getEnabled = (chunkId, componentTypeId, outBuffer) =>
	entityMaskManager.getEnabled(chunkId, componentTypeId, outBuffer)
export const getIndicesFromMask = (maskId, chunkId, outBuffer) =>
	entityMaskManager.getIndicesFromMask(maskId, chunkId, outBuffer)
export const getMaskId = name => entityMaskManager.getMaskIdByName(name)
export const setBit = (maskId, chunkId, indexInChunk) => entityMaskManager.setBit(maskId, chunkId, indexInChunk)
export const clearBit = (maskId, chunkId, indexInChunk) => entityMaskManager.clearBit(maskId, chunkId, indexInChunk)
export const isBitSet = (maskId, chunkId, indexInChunk) => entityMaskManager.isBitSet(maskId, chunkId, indexInChunk)

// --- Dirty Tracking Component Pattern Helpers ---
// Broad-phase: Marks the entire component type as dirty for a chunk. Call this ONCE per chunk, outside the entity loop.
export const markComponentDirty = (chunkId, componentTypeId) => {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markComponentDirty(chunkId, componentTypeId, version)
}

// Narrow-phase: Marks a specific entity as dirty. Call this inside an entity loop for `isTrackable` components.
export const markEntityDirty = (chunkId, indexInChunk, componentTypeId) => {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntityDirty(chunkId, indexInChunk, componentTypeId, version)
}
export const markEntityDirtyById = (entityId, componentTypeId) => {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntityDirtyById(entityId, componentTypeId, version)
}

export const markEntitiesDirty = (chunkId, indexInChunk, componentTypeIds) => {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntitiesDirty(chunkId, indexInChunk, componentTypeIds, version)
}
export const markEntitiesDirtyById = (entityId, componentTypeIds) => {
	const version = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	entityManager.markEntitiesDirtyById(entityId, componentTypeIds, version)
}

// Querying for dirty entities (narrow-phase).
export const getDirty = (chunkId, componentTypeId, outBuffer) => {
	// This helper automatically reads the correct version range from the global execution context,
	// simplifying task code.
	const lastVersion = contextU32View[CTX_LAST_VERSION_OFFSET]
	const currentVersion = contextU32View[CTX_CURRENT_VERSION_OFFSET]
	return entityManager.getDirty(chunkId, componentTypeId, lastVersion, currentVersion, outBuffer)
}

// --- Command Buffer: Bulk & Other ---
export const destroyByQuery = (query, layer) => entityCommandBuffer.destroyByQuery(query, layer)
export const destroyEntitiesInChunk = (chunkId, layer) => entityCommandBuffer.destroyEntitiesInChunk(chunkId, layer)
export const instantiate = (payload, count = 1, layer) => entityCommandBuffer.instantiate(payload, count, layer)
export const instantiateSilent = (payload, count = 1, layer) =>
	entityCommandBuffer.instantiateSilent(payload, count, layer)

// --- Query-related helpers ---
export const getComponentData = (chunkId, componentTypeId) => entityStore.chunkComponentData[chunkId][componentTypeId]
export const getChunkSize = chunkId => entityStore.chunkSizes[chunkId]
export const getEntities = chunkId => entityStore.chunkComponentData[chunkId].entities
export const getComponentTypeIDsForArchetype = archetypeId =>
	entityManager.getComponentTypeIDsForArchetypeAlloc(archetypeId)

// --- Query ---
export const getQuery = options => queryManager.getQuery(options)

// --- Entity manager ---
export const getEntityLocation = entityId => entityManager.getEntityLocation(entityId) // allocating. Prefer getEntityChunkId / getEntityIndexInChunk in hot paths.
export const getEntityChunkId = entityId => entityManager.getEntityChunkId(entityId)
export const getEntityIndexInChunk = entityId => entityManager.getEntityIndexInChunk(entityId)

/**
 * TEST/DEBUG ONLY.
 *
 * This is a convenience for tests and HMR. It triggers the full compile->execute->clear
 * sequence immediately, bypassing the Scheduler's per-frequency command-buffer barrier.
 *
 * Real per-frame tasks must NOT use this: they rely on the Scheduler's own command-buffer
 * flush/barrier between frequency groups. This exists so self-contained test systems can
 * force an immediate flush to verify results within a single synchronous block.
 *
 * If no tick is provided, it defaults to `currentTick + 1` to align with the engine's
 * reactivity model. This delegates to the central ECS API.
 */
export const flush = timestampTick => ecs.executeCommandBuffer(timestampTick)
