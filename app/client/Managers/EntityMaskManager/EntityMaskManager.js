import { entityStore, MAX_CHUNKS, MASK_PARTS } from '../EntityManager/EntityManager.js'
import { componentBitFlags } from '../ComponentManager/ComponentSchema.js'
import { computeResizeCapacity } from '../../Core/ResizeStrategy.js'
const { archetypeMatches } = await import(`../../Core/ArchetypeMatcher.js`)
import { radixSort3x64 } from '../../Core/Algorithms/RadixSorter/specialized.js'
const { getConstantsForProperty } = await import(`@managers/ComponentManager/ComponentConstants.js`)

/* Turns O(N) problems into O(K) problems (where K is the count of relevant entities). */

// only useful when need to filter out small subset, bypassing archetype churn,
// where ~<10% entities needs to be processed.

//! Make part of query as enabled:[componentID]? but then who "turns off the lights?" check each time we disable? nah.
//! so many fun things could be applied only for entity-level iterations, yet they do not allow chunk-level optimizations.

// wtf was I even talking about there?

export class EntityMaskManager {
	async init(engine) {
		// --- Dynamically imported modules ---
		const defsModule = await import(`@managers/EntityMaskManager/MaskDefinitions.js`)
		this.maskDefinitions = defsModule.MaskDefinitions

		// --- Internal State ---
		this.maskSets = [] // Array of { name, type, allocationQuery, historyLength, masksByChunk }
		this.maskSetIdCounter = 0
		this.nameToId = new Map()
		this.componentToEnableMaskId = new Map()
		this.maskSetsByArchetype = [] // Array<Array<number>>: maskSetIds matching each archetypeId
		this._archetypeIndexGen = 0 // cache invalidation generation counter
		this._archetypeIndexGenByArchetype = [] // generation at which each archetype's list was computed
		this.initialStateMap = new Map() // Map<typeId, Map<propName, Map<value, maskId>>>

		// --- Pre-allocated structures for performance ---
		this._movesByChunkPair = new Map()
		this._moveBatchPool = []

		// --- Pre-allocated structures for batch moves ---
		this._batchMoveCapacity = 256
		this._batchMoveSortKeys = new BigUint64Array(this._batchMoveCapacity)
		this._batchMoveOldIndices = new Uint32Array(this._batchMoveCapacity)
		this._batchMoveNewIndices = new Uint32Array(this._batchMoveCapacity)
		this._tempBatchMoveSortKeys = new BigUint64Array(this._batchMoveCapacity)
		this._tempBatchMoveOldIndices = new Uint32Array(this._batchMoveCapacity)
		this._tempBatchMoveNewIndices = new Uint32Array(this._batchMoveCapacity)

		this._poolIndex = 0

		this.entityManager = engine.entityManager

		this.registerDeclarativeMasks()
	}

	registerDeclarativeMasks() {
		for (const name in this.maskDefinitions) {
			const def = this.maskDefinitions[name]
			const maskId = this.createMask(name, def.rule)

			// --- Handle declarative enableable/trackable masks ---
			if (def.isEnableableFor !== undefined) {
				this.componentToEnableMaskId.set(def.isEnableableFor, maskId)
			}

			// --- Handle automatic mask binding on value change ---
			if (def.autoMaskOnValue) {
				const { component, property } = def.autoMaskOnValue
				let { value } = def.autoMaskOnValue

				// --- Auto-derive value if not provided ---
				if (value === undefined) {
					// Convention: mask name 'isSpawning' -> enum key 'SPAWNING'
					const enumKey = name.startsWith('is') ? name.substring(2).toUpperCase() : name.toUpperCase()
					const constants = getConstantsForProperty(component, property)
					if (constants && constants[enumKey] !== undefined) {
						value = constants[enumKey]
					} else {
						console.warn(
							`[EntityMaskManager] Could not auto-derive value for autoMaskOnValue on mask "${name}". No constant found for key "${enumKey}".`,
						)
						continue // Skip adding to the binding map
					}
				}

				if (!this.initialStateMap.has(component)) {
					this.initialStateMap.set(component, new Map())
				}
				const propMap = this.initialStateMap.get(component)
				if (!propMap.has(property)) {
					propMap.set(property, new Map())
				}
				const valueMap = propMap.get(property)
				valueMap.set(value, maskId)
			}
		}
	}

	_resizeBatchMoveArrays(requiredCapacity) {
		const oldCapacity = this._batchMoveCapacity
		const newCapacity = computeResizeCapacity(requiredCapacity)
		console.warn(`[EntityMaskManager] Resizing batch move arrays from ${oldCapacity} to ${newCapacity}.`)
		this._batchMoveCapacity = newCapacity

		const newSortKeys = new BigUint64Array(newCapacity)
		newSortKeys.set(this._batchMoveSortKeys)
		this._batchMoveSortKeys = newSortKeys

		const newOldIndices = new Uint32Array(newCapacity)
		newOldIndices.set(this._batchMoveOldIndices)
		this._batchMoveOldIndices = newOldIndices

		const newNewIndices = new Uint32Array(newCapacity)
		newNewIndices.set(this._batchMoveNewIndices)
		this._batchMoveNewIndices = newNewIndices

		this._tempBatchMoveSortKeys = new BigUint64Array(newCapacity)
		this._tempBatchMoveOldIndices = new Uint32Array(newCapacity)
		this._tempBatchMoveNewIndices = new Uint32Array(newCapacity)
	}

	getEnabledMask(componentTypeId) {
		// Mask must have been registered at startup.
		// If this returns undefined, it means the component was not declared with
		// `meta: { isEnableable: true }` in its schema. The calling function will throw
		// a native error, which is the desired behavior.
		return this.componentToEnableMaskId.get(componentTypeId)
	}

	enableComponent(chunkId, indexInChunk, componentTypeId) {
		const maskId = this.getEnabledMask(componentTypeId)
		this.setBit(maskId, chunkId, indexInChunk)
	}

	enableComponentById(entityId, componentTypeId) {
		const maskId = this.getEnabledMask(componentTypeId)
		this.setBitById(maskId, entityId)
	}

	disableComponent(chunkId, indexInChunk, componentTypeId) {
		const maskId = this.getEnabledMask(componentTypeId)
		this.clearBit(maskId, chunkId, indexInChunk)
	}

	disableComponentById(entityId, componentTypeId) {
		const maskId = this.getEnabledMask(componentTypeId)
		this.clearBitById(maskId, entityId)
	}

	getEnabled(chunkId, componentTypeId, outBuffer) {
		const maskId = this.componentToEnableMaskId.get(componentTypeId)
		// If maskId is undefined here, it means the component was not declared as
		// `isEnableable`. The subsequent call to getIndicesFromMask will throw a native
		// TypeError, which is the desired behavior.
		return this.getIndicesFromMask(maskId, chunkId, outBuffer)
	}

	/**
	 * Retrieves read-only information about a mask set.
	 * @param {number} maskSetId The ID of the mask set.
	 * @returns {{name: string, type: MASK_TYPE, historyLength?: number} | undefined}
	 */
	getMaskSetInfo(maskSetId) {
		const maskSet = this.maskSets[maskSetId]
		if (!maskSet) {
			return undefined
		}
		return {
			name: maskSet.name,
			type: maskSet.type,
			historyLength: maskSet.historyLength,
		}
	}

	getMaskIdByName(name) {
		return this.nameToId.get(name)
	}

	createMask(name, allocationRuleDef) {
		if (this.nameToId.has(name)) {
			return this.nameToId.get(name)
		}
		if (!name || !allocationRuleDef) {
			throw new Error('[EntityMaskManager] A name and allocationRuleDef are required to create a mask set.')
		}

		const maskSetId = this.maskSetIdCounter++
		this.maskSets[maskSetId] = {
			name,
			allocationRule: this._buildAllocationRule(allocationRuleDef),
			masksByChunk: new Array(MAX_CHUNKS), // Will hold Uint32Array views
		}
		this.nameToId.set(name, maskSetId)

		// No back-filling. Allocation is now lazy: bitmaps are allocated on first write
		// via _ensureMaskAllocated, not eagerly per chunk.
		// Invalidate the archetype mask index so newly created masks are picked up
		// on the next archetype lookup.
		this._archetypeIndexGen++
		return maskSetId
	}

	// --- Write API (Immediate & Atomic) ---

	setBit(maskSetId, chunkId, indexInChunk) {
		const maskSet = this.maskSets[maskSetId]
		this._ensureMaskAllocated(maskSet, chunkId)
		const mask = maskSet.masksByChunk[chunkId]

		const wordIndex = indexInChunk >>> 5
		const bitInWord = 1 << (indexInChunk & 31)
		Atomics.or(mask, wordIndex, bitInWord)
	}

	setBitById(maskSetId, entityId) {
		const chunkId = this.entityManager.getEntityChunkId(entityId)
		const indexInChunk = this.entityManager.getEntityIndexInChunk(entityId)
		const maskSet = this.maskSets[maskSetId]
		this._ensureMaskAllocated(maskSet, chunkId)
		const mask = maskSet.masksByChunk[chunkId]

		const wordIndex = indexInChunk >>> 5
		const bitInWord = 1 << (indexInChunk & 31)
		Atomics.or(mask, wordIndex, bitInWord)
	}

	clearBit(maskSetId, chunkId, indexInChunk) {
		const maskSet = this.maskSets[maskSetId]
		const mask = maskSet.masksByChunk[chunkId]
		if (!mask) return // Nothing was ever set for this chunk; nothing to clear.

		const wordIndex = indexInChunk >>> 5
		const bitInWord = 1 << (indexInChunk & 31)
		Atomics.and(mask, wordIndex, ~bitInWord)
	}

	clearBitById(maskSetId, entityId) {
		const chunkId = this.entityManager.getEntityChunkId(entityId)
		const indexInChunk = this.entityManager.getEntityIndexInChunk(entityId)
		const maskSet = this.maskSets[maskSetId]
		const mask = maskSet.masksByChunk[chunkId]
		if (!mask) return // Nothing was ever set for this chunk; nothing to clear.

		const wordIndex = indexInChunk >>> 5
		const bitInWord = 1 << (indexInChunk & 31)
		Atomics.and(mask, wordIndex, ~bitInWord)
	}

	isBitSet(maskSetId, chunkId, indexInChunk) {
		const maskSet = this.maskSets[maskSetId]
		const mask = maskSet.masksByChunk[chunkId]
		if (!mask) return false // Nothing was ever set for this chunk; bit is not set.

		const wordIndex = indexInChunk >>> 5
		const bitInWord = 1 << (indexInChunk & 31)
		// A non-atomic read is safe here. This method is called from a system's `update` on the main thread, after any parallel writers have finished.
		const word = mask[wordIndex]
		return (word & bitInWord) !== 0
	}

	getIndicesFromMask(maskSetId, chunkId, outBuffer) {
		const maskSet = this.maskSets[maskSetId]
		// If `maskSet` is undefined, it's likely because `maskSetId` was undefined.
		// This can happen if getEnabled() was called for a component that was not
		// declared as `isEnableable` in its schema. The following line will then throw
		// a native TypeError, which is the desired behavior to signal a developer error.
		const mask = maskSet.masksByChunk[chunkId]
		if (!mask) return 0 // Nothing was ever set for this chunk; no matching indices.

		const size = entityStore.chunkSizes[chunkId]
		let count = 0
		const numWords = Math.ceil(size / 32)

		for (let i = 0; i < numWords; i++) {
			let bits = mask[i] // Non-atomic read is safe here.
			if (bits === 0) continue

			const offset = i << 5
			while (bits !== 0) {
				const t = bits & -bits
				const indexInWord = 31 - Math.clz32(t)
				const entityIndex = offset | indexInWord

				if (entityIndex >= size) break

				outBuffer[count++] = entityIndex
				bits ^= t
			}
		}
		return count
	}

	isComponentEnabled(chunkId, indexInChunk, componentTypeId) {
		const maskId = this.componentToEnableMaskId.get(componentTypeId)
		// If maskId is undefined, the component was not declared as `isEnableable`.
		// The subsequent call to isBitSet will receive an undefined maskId and throw
		// a native TypeError, which is the desired behavior to signal a developer error.
		return this.isBitSet(maskId, chunkId, indexInChunk)
	}

	/**
	 * Resets the BitmaskManager's internal state. Primarily used for test isolation.
	 * This will clear all registered mask sets.
	 */
	clear() {
		this.maskSets = []
		this.maskSetIdCounter = 0
		this.nameToId.clear()
		this.componentToEnableMaskId.clear()
		this.initialStateMap.clear()
	}

	handleChunkCreated = (chunkId, archetypeId) => {
		// Allocation is now lazy: bitmaps are allocated on first write via
		// _ensureMaskAllocated. This avoids allocating per-chunk bitmaps for masks
		// that never have any members (Problem 3: memory duplication).
	}

	_buildAllocationRule(ruleDef) {
		const rule = {}
		if (ruleDef.with) {
			rule.with = new BigUint64Array(MASK_PARTS)
			for (const id of ruleDef.with) {
				const partIndex = Math.floor(id / 64)
				rule.with[partIndex] |= componentBitFlags[id]
			}
		}
		if (ruleDef.without) {
			rule.without = new BigUint64Array(MASK_PARTS)
			for (const id of ruleDef.without) {
				const partIndex = Math.floor(id / 64)
				rule.without[partIndex] |= componentBitFlags[id]
			}
		}
		return rule
	}

	/**
	 * Returns the list of maskSetIds whose allocation rule matches the given archetype.
	 * Results are cached per archetype and invalidated when a new mask is created.
	 * Both returned lists are sorted ascending by maskSetId (iteration order in createMask).
	 * @private
	 */
	_getMaskSetsForArchetype(archetypeId) {
		if (this._archetypeIndexGenByArchetype[archetypeId] === this._archetypeIndexGen) {
			return this.maskSetsByArchetype[archetypeId]
		}
		const list = []
		for (let maskSetId = 0; maskSetId < this.maskSetIdCounter; maskSetId++) {
			const maskSet = this.maskSets[maskSetId]
			if (archetypeMatches(archetypeId, maskSet.allocationRule)) {
				list.push(maskSetId)
			}
		}
		this.maskSetsByArchetype[archetypeId] = list
		this._archetypeIndexGenByArchetype[archetypeId] = this._archetypeIndexGen
		return list
	}

	/**
	 * Returns the deduplicated, sorted union of maskSetIds matching either the old or new archetype.
	 * Used to gate move/swap hooks so only relevant masks are touched per entity transition.
	 * @private
	 */
	_getRelevantMaskSetIds(oldArchetypeId, newArchetypeId) {
		const oldList = this._getMaskSetsForArchetype(oldArchetypeId)
		const newList = this._getMaskSetsForArchetype(newArchetypeId)
		const result = []
		let oi = 0
		let ni = 0
		while (oi < oldList.length || ni < newList.length) {
			let maskId
			if (ni >= newList.length) {
				maskId = oldList[oi++]
			} else if (oi >= oldList.length) {
				maskId = newList[ni++]
			} else if (oldList[oi] < newList[ni]) {
				maskId = oldList[oi++]
			} else if (newList[ni] < oldList[oi]) {
				maskId = newList[ni++]
			} else {
				maskId = oldList[oi++]
				ni++
			}
			result.push(maskId)
		}
		return result
	}

	_allocateMaskForChunk(maskSet, chunkId) {
		const capacity = entityStore.chunkCapacities[chunkId]

		const words = Math.ceil(capacity / 32)
		const buffer = new SharedArrayBuffer(words * 4)
		maskSet.masksByChunk[chunkId] = new Uint32Array(buffer)
	}

	/**
	 * Ensures a mask bitmap exists for the given chunk, allocating it lazily on first use.
	 * No-op if already allocated.
	 * @private
	 */
	_ensureMaskAllocated(maskSet, chunkId) {
		if (maskSet.masksByChunk[chunkId]) return
		this._allocateMaskForChunk(maskSet, chunkId)
	}

	handleChunkDestroyed = chunkId => {
		const archetypeId = entityStore.chunkArchetypeIds[chunkId]
		if (!archetypeId) return // No archetype, no masks allocated for this chunk.

		// Only masks matching this chunk's archetype could have a bitmap here.
		// With lazy allocation most are already undefined, but we still avoid
		// iterating every registered mask set (Problem 2).
		const relevantMasks = this._getMaskSetsForArchetype(archetypeId)
		for (let m = 0; m < relevantMasks.length; m++) {
			const maskSet = this.maskSets[relevantMasks[m]]
			// Just dereference buffer for GC.
			maskSet.masksByChunk[chunkId] = undefined
		}
	}

	/**
	 * Handles mask updates when a single entity moves between chunks.
	 * This is the non-batching, allocation-free version for single entity moves.
	 * @param {object} oldLocation The entity's old location { chunkId, indexInChunk }.
	 * @param {object} newLocation The entity's new location { chunkId, indexInChunk }.
	 */
	handleEntityMoved(oldLocation, newLocation) {
		const oldChunkId = oldLocation.chunkId
		const newChunkId = newLocation.chunkId
		const oldIndex = oldLocation.indexInChunk
		const newIndex = newLocation.indexInChunk

		const oldArchetypeId = entityStore.chunkArchetypeIds[oldChunkId]
		const newArchetypeId = entityStore.chunkArchetypeIds[newChunkId]
		const relevantMasks = this._getRelevantMaskSetIds(oldArchetypeId, newArchetypeId)

		for (let m = 0; m < relevantMasks.length; m++) {
			const maskSet = this.maskSets[relevantMasks[m]]
			const oldMask = maskSet.masksByChunk[oldChunkId]

			let isSet = false
			if (oldMask) {
				const oldWordIndex = oldIndex >>> 5
				const oldBitInWord = 1 << (oldIndex & 31)
				isSet = (oldMask[oldWordIndex] & oldBitInWord) !== 0 // Non-atomic read is safe here
				oldMask[oldWordIndex] &= ~oldBitInWord
			}

			const newWordIndex = newIndex >>> 5
			const newBitInWord = 1 << (newIndex & 31)
			if (isSet) {
				this._ensureMaskAllocated(maskSet, newChunkId)
				const newMask = maskSet.masksByChunk[newChunkId]
				newMask[newWordIndex] |= newBitInWord
			} else {
				const newMask = maskSet.masksByChunk[newChunkId]
				if (newMask) {
					newMask[newWordIndex] &= ~newBitInWord
				}
				// If no bitmap exists, bit is already 0 (SharedArrayBuffer is zero-initialized).
				// No allocation needed.
			}
		}
	}

	/**
	 * Handles mask updates when a batch of entities moves between chunks.
	 * @param {Uint32Array} oldPackedLocations
	 * @param {Uint32Array} oldIndices
	 * @param {Uint32Array} newPackedLocations
	 * @param {Uint32Array} newIndices
	 * @param {number} count
	 * @private
	 */
	handleEntitiesMovedInBatch(oldPackedLocations, oldIndicesInChunk, newPackedLocations, newIndicesInChunk, count) {
		if (count === 0) return
		if (count > this._batchMoveCapacity) this._resizeBatchMoveArrays(count)

		// 1. Populate sortable scratch arrays.
		for (let i = 0; i < count; i++) {
			const oldChunkId = oldPackedLocations[i] & 0xffff
			const newChunkId = newPackedLocations[i] & 0xffff
			const sortKey = (BigInt(oldChunkId) << 32n) | BigInt(newChunkId)

			this._batchMoveSortKeys[i] = sortKey
			this._batchMoveOldIndices[i] = oldIndicesInChunk[i]
			this._batchMoveNewIndices[i] = newIndicesInChunk[i]
		}

		// 2. Radix sort all scratch arrays based on the composite sort key.
		radixSort3x64(
			this._batchMoveSortKeys.subarray(0, count),
			this._batchMoveOldIndices.subarray(0, count),
			this._batchMoveNewIndices.subarray(0, count),
			this._tempBatchMoveSortKeys.subarray(0, count),
			this._tempBatchMoveOldIndices.subarray(0, count),
			this._tempBatchMoveNewIndices.subarray(0, count),
		)

		// 3. Iterate through the sorted arrays and process one chunk-pair-batch at a time.
		let i = 0
		while (i < count) {
			const sortKey = this._batchMoveSortKeys[i]
			const oldChunkId = Number(sortKey >> 32n)
			const newChunkId = Number(sortKey & 0xffffffffn)

			// Find the end of the current batch.
			let batchEnd = i + 1
			while (batchEnd < count && this._batchMoveSortKeys[batchEnd] === sortKey) {
				batchEnd++
			}

			const oldArchetypeId = entityStore.chunkArchetypeIds[oldChunkId]
			const newArchetypeId = entityStore.chunkArchetypeIds[newChunkId]
			const relevantMasks = this._getRelevantMaskSetIds(oldArchetypeId, newArchetypeId)

			// Now, for this specific chunk-to-chunk move, iterate through relevant mask sets only.
			for (let m = 0; m < relevantMasks.length; m++) {
				const maskSet = this.maskSets[relevantMasks[m]]
				const oldMask = maskSet.masksByChunk[oldChunkId]

				for (let j = i; j < batchEnd; j++) {
					const oldIndex = this._batchMoveOldIndices[j]
					const newIndex = this._batchMoveNewIndices[j]
					let isSet = false
					if (oldMask) {
						const oldWordIndex = oldIndex >>> 5,
							oldBitInWord = 1 << (oldIndex & 31) // Non-atomic read is safe here
						isSet = (oldMask[oldWordIndex] & oldBitInWord) !== 0
						oldMask[oldWordIndex] &= ~oldBitInWord
					}
					const newWordIndex = newIndex >>> 5,
						newBitInWord = 1 << (newIndex & 31)
					if (isSet) {
						this._ensureMaskAllocated(maskSet, newChunkId)
						const newMask = maskSet.masksByChunk[newChunkId]
						newMask[newWordIndex] |= newBitInWord
					} else {
						const newMask = maskSet.masksByChunk[newChunkId]
						if (newMask) {
							newMask[newWordIndex] &= ~newBitInWord
						}
						// If no bitmap exists, bit is already 0 (SharedArrayBuffer is zero-initialized).
					}
				}
			}
			i = batchEnd
		}
	}

	handleEntitiesMoved = moveBatch => {
		if (moveBatch.entityIds.length === 0) return

		// 1. Group moves by their source and destination chunks. This is a huge optimization
		// that allows us to process entities moving between the same two chunks in a batch.
		// We reuse a class-level map and a pool of batch objects to eliminate allocations.
		const movesByChunkPair = this._movesByChunkPair
		movesByChunkPair.clear()
		this._poolIndex = 0

		for (let i = 0; i < moveBatch.entityIds.length; i++) {
			const oldLocation = moveBatch.oldLocations[i]
			const newLocation = moveBatch.newLocations[i]
			// Bit-pack old and new chunk IDs into a single 32-bit integer key.
			// This is allocation-free and much faster than string manipulation.
			const key = (oldLocation.chunkId << 16) | newLocation.chunkId

			let batch = movesByChunkPair.get(key)
			if (!batch) {
				batch = this._getBatchFromPool()
				movesByChunkPair.set(key, batch)
			}
			batch.oldIndices.push(oldLocation.indexInChunk)
			batch.newIndices.push(newLocation.indexInChunk)
		}

		// 2. Process the grouped moves.
		for (const [key, { oldIndices, newIndices }] of movesByChunkPair.entries()) {
			// Unpack the chunk IDs from the numeric key.
			const oldChunkId = key >> 16
			const newChunkId = key & 0xffff

			const oldArchetypeId = entityStore.chunkArchetypeIds[oldChunkId]
			const newArchetypeId = entityStore.chunkArchetypeIds[newChunkId]
			const relevantMasks = this._getRelevantMaskSetIds(oldArchetypeId, newArchetypeId)

			// Now, for this specific chunk-to-chunk move, iterate through relevant mask sets only.
			for (let m = 0; m < relevantMasks.length; m++) {
				const maskSet = this.maskSets[relevantMasks[m]]
				const oldMask = maskSet.masksByChunk[oldChunkId]

				for (let i = 0; i < oldIndices.length; i++) {
					const oldIndex = oldIndices[i]
					const newIndex = newIndices[i]

					let isSet = false
					// Only read from oldMask if it exists.
					if (oldMask) {
						const oldWordIndex = oldIndex >>> 5
						const oldBitInWord = 1 << (oldIndex & 31)
						isSet = (oldMask[oldWordIndex] & oldBitInWord) !== 0 // Non-atomic read is safe here
						// After reading, clear the bit at the old location. This is crucial to prevent
						// stale state if the slot is reused by a swap or a new entity.
						Atomics.and(oldMask, oldWordIndex, ~oldBitInWord)
					}
					// If oldMask doesn't exist, isSet remains false. This is correct, as the
					// entity is moving into an archetype that has the mask, so its state for
					// this mask should be initialized to 0 (cleared).

					// Now, write the correct state to the new location.
					const newWordIndex = newIndex >>> 5
					const newBitInWord = 1 << (newIndex & 31)
					if (isSet) {
						this._ensureMaskAllocated(maskSet, newChunkId)
						const newMask = maskSet.masksByChunk[newChunkId]
						Atomics.or(newMask, newWordIndex, newBitInWord)
					} else {
						const newMask = maskSet.masksByChunk[newChunkId]
						if (newMask) {
							Atomics.and(newMask, newWordIndex, ~newBitInWord)
						}
						// If no bitmap exists, bit is already 0 (SharedArrayBuffer is zero-initialized).
					}
				}
			}
		}
	}

	/**
	 * Handles mask updates when entities are swapped within a chunk to fill holes from removals.
	 * This is a critical hook for maintaining mask integrity during `destroyEntity` operations.
	 */
	handleEntitiesSwapped = (chunkId, swapCount, oldIndices, newIndices) => {
		if (swapCount === 0) return

		const archetypeId = entityStore.chunkArchetypeIds[chunkId]
		const relevantMasks = this._getMaskSetsForArchetype(archetypeId)

		// By iterating through relevant mask sets first, we reduce redundant lookups and improve cache coherency.
		for (let m = 0; m < relevantMasks.length; m++) {
			const maskSet = this.maskSets[relevantMasks[m]]
			const mask = maskSet.masksByChunk[chunkId]
			if (!mask) continue

			for (let i = 0; i < swapCount; i++) {
				const oldIndex = oldIndices[i]
				const newIndex = newIndices[i]

				const oldWordIndex = oldIndex >>> 5
				const oldBitInWord = 1 << (oldIndex & 31)
				const isSet = (mask[oldWordIndex] & oldBitInWord) !== 0 // Non-atomic read is safe here

				const newWordIndex = newIndex >>> 5
				const newBitInWord = 1 << (newIndex & 31)

				if (isSet) mask[newWordIndex] |= newBitInWord
				else mask[newWordIndex] &= ~newBitInWord
				// The old location at `oldIndex` is now inaccessible because the chunk size has
				// been reduced. However, if a new entity is added to the chunk, it can occupy
				// this slot. We must clear the bit to prevent the new entity from inheriting a stale state.
				mask[oldWordIndex] &= ~oldBitInWord
			}
		}
	}

	/**
	 * Retrieves a reusable batch object from a pool to avoid allocations in hot paths.
	 * @private
	 */
	_getBatchFromPool() {
		let batch = this._moveBatchPool[this._poolIndex]
		if (!batch) {
			batch = { oldIndices: [], newIndices: [] }
			this._moveBatchPool.push(batch)
		}
		batch.oldIndices.length = 0
		batch.newIndices.length = 0
		this._poolIndex++
		return batch
	}
}

export const entityMaskManager = new EntityMaskManager()
