import { MASK_PARTS, MAX_COMPONENTS, componentBitFlags } from '../Managers/ComponentManager/ComponentSchema.js'

let entityStore
let tempMask

/**
 * Wires the entity store for this execution context (main thread or worker).
 * Each worker gets its own module instance, so state is per-context.
 * @param {object} context
 * @param {object} context.entityStore The shared entity store.
 */
export function init(context) {
	if (!context?.entityStore) {
		throw new Error('[kernel] Initialization failed: `entityStore` is required.')
	}
	entityStore = context.entityStore
	tempMask = new BigUint64Array(MASK_PARTS)
}

/**
 * Retrieves the component data for a specific chunk and component type.
 * @param {number} chunkId The ID of the chunk.
 * @param {number} componentTypeId The TypeID of the component.
 * @returns {object | undefined} The component data object for the chunk, or undefined if not found.
 */
export function getComponentData(chunkId, componentTypeId) {
	const chunkData = entityStore.chunkComponentData[chunkId]
	if (!chunkData) {
		console.error(
			`[Worker ${typeof self !== 'undefined' && self.id ? self.id : 'main'}] Kernel.getComponentData: chunkData for chunkId ${chunkId} is UNDEFINED when requesting component ${componentTypeId}.`,
		)
		return undefined
	}
	return chunkData[componentTypeId]
}

export function getChunkSize(chunkId) {
	return entityStore.chunkSizes[chunkId]
}

export function getEntities(chunkId) {
	return entityStore.chunkComponentData[chunkId].entities
}

/**
 * Checks if a given entity has a set of components.
 * This is a thread-safe, read-only operation, perfect for relationship traversal.
 * @param {bigint} entityId The ID of the entity to check.
 * @param {BigUint64Array} componentMask The mask of components to check for, created with `createComponentMask`.
 * @returns {boolean} True if the entity has all components in the mask.
 */
export function entityHasComponents(entityId, componentMask) {
	const entityIndex = Number(entityId & 0xffffffffn)

	// This is a direct, non-atomic read. It's safe because the main thread is the sole writer
	// and workers are sole readers of this data during the parallel execution phase.
	// The memory visibility is guaranteed by the scheduler's frame synchronization barriers.
	const packedLocation = entityStore.entityPackedLocations[entityIndex]

	if (packedLocation === 0) {
		return false // Entity is not active or has no components.
	}

	const archetypeId = packedLocation >> 16
	const archetypeMaskOffset = archetypeId * MASK_PARTS

	// Check if the entity's archetype mask contains all bits from the componentMask.
	for (let i = 0; i < MASK_PARTS; i++) {
		const entityMaskPart = entityStore.archetypeMasks[archetypeMaskOffset + i]
		const checkMaskPart = componentMask[i]
		if ((entityMaskPart & checkMaskPart) !== checkMaskPart) {
			return false
		}
	}

	return true
}

/**
 * Creates a component mask from a list of component type IDs.
 * This is a helper for use within kernels to create masks for `entityHasComponents`.
 * The returned mask is a reference to an internal, reusable buffer and should not be stored.
 * @param {number[]} componentTypeIDs An array of component type IDs.
 * @returns {BigUint64Array} A reference to an internal, reusable mask. Do not store this reference.
 */
export function createComponentMask(componentTypeIDs) {
	tempMask.fill(0n)
	for (const typeID of componentTypeIDs) {
		if (typeID >= MAX_COMPONENTS) {
			// This check is important for worker stability.
			console.error(`[Kernel] createComponentMask: Component type ID ${typeID} exceeds MAX_COMPONENTS.`)
			continue
		}
		const partIndex = Math.floor(typeID / 64)
		tempMask[partIndex] |= componentBitFlags[typeID]
	}
	return tempMask
}

/**
 * Signals to the engine that a component type has been modified within this chunk.
 * This updates the chunk's "high-water mark" for the component, which allows
 * reactive queries to efficiently detect that this chunk contains changes.
 *
 * This is the single, unified method for marking data as dirty for broad-phase culling.
 * It is safe to call from both the main thread and worker threads.
 * @param {number} chunkId The ID of the chunk.
 * @param {number} typeId The component type ID to mark.
 * @param {number} version The current game version.
 */
export function markDirty(chunkId, typeId, version) {
	const archetypeId = entityStore.chunkArchetypeIds[chunkId]
	// An archetypeId of 0 is valid (for an empty archetype), but a chunk with it should have no components.
	// A chunkId of 0 is the NULL_CHUNK_ID.
	if (archetypeId === undefined) return

	const indexInArchetype = entityStore.archetypeComponentIndexMapData[archetypeId * MAX_COMPONENTS + typeId]

	// 0xffff is the sentinel for "not present".
	if (indexInArchetype === 0xffff) return

	const archetypeDirtyVersions = entityStore.chunkArchetypeDirtyVersions[chunkId]
	if (!archetypeDirtyVersions) return // This can happen if chunk was just created/recycled.

	let oldValue = Atomics.load(archetypeDirtyVersions, indexInArchetype)
	// This is a standard lock-free pattern to "set if greater".
	while (version > oldValue) {
		const result = Atomics.compareExchange(archetypeDirtyVersions, indexInArchetype, oldValue, version)
		// If the exchange was successful (we won the race), we're done.
		if (result === oldValue) break
		// If it failed, another thread set a new value. We loop and try again with the new value.
		oldValue = result
	}
}
