import {
	flush,
	compile,
	instantiate,
	getQuery,
	getEntities,
	getChunkSize,
	createScratchBuffer,
	getEntityLocation,
	enableComponentById,
	disableComponentById,
	getEnabled,
	enableComponent,
	disableComponent,
	isComponentEnabled,
	getIndicesFromMask,
	setBit,
	addComponent,
	destroyEntity,
} from '@core/systemAPI.js'

const { engine } = await import(`@client/Engine.js`)
const { ecs, testManager } = engine.getManagers()
const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

const { entityMaskManager } = engine.getManagers()

// Use existing components for testing to avoid schema changes.
const { componentA, componentB, hitFlash, maskTestComponent } = ecs.getComponentIDs()

/**
 * A test system dedicated to testing the new GeneralizedBitmaskFilters functionality.
 * It verifies the creation, writing, and querying of both State and Event masks.
 */
function runEntityMaskManagerTests() {
	// Helpers to make tests cleaner
	const cleanup = () => {
		ecs.destroyAll()
		flush()
	}

	describe('EntityMaskManager', () => {
		// --- STATE MASK TESTS ---
		describe('State Masks', () => {
			it('should set, clear, and query bits for a state mask', () => {
				cleanup()

				// 1. Setup: Register a mask that allocates for archetypes with componentA
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:selected', allocationRule)

				// 2. Create entities that will match the allocation query
				const payload = compile({ componentA: {} })
				const entities = [instantiate(payload, 1), instantiate(payload, 1), instantiate(payload, 1)]
				flush()

				// 3. Get real entity IDs and chunk info
				const query = getQuery({ with: [componentA] })
				const chunkIds = query.getChunks()
				expect(chunkIds.length).toBe(1)
				const chunkId = chunkIds[0]
				const realEntities = getEntities(chunkId).slice(0, getChunkSize(chunkId))
				expect(realEntities.length).toBe(3)
				const scratchBuffer = createScratchBuffer()

				// 4. Action: Set bits for specific entities
				entityMaskManager.setBitById(selectedMaskId, realEntities[0])
				entityMaskManager.setBitById(selectedMaskId, realEntities[2])

				// 5. Verification: Check which entities are selected
				let selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(2)
				const selectedIndices = Array.from(scratchBuffer.slice(0, selectedCount))
				// The indices in the chunk should be 0 and 2
				expect(selectedIndices.includes(0)).toBe(true)
				expect(selectedIndices.includes(1)).toBe(false)
				expect(selectedIndices.includes(2)).toBe(true)

				// 6. Action: Clear a bit
				entityMaskManager.clearBitById(selectedMaskId, realEntities[0])

				// 7. Verification: Check again
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(1)
				expect(scratchBuffer[0]).toBe(2) // Only entity at index 2 should be left
			})

			it('should correctly handle swap-and-pop during entity moves', () => {
				cleanup()

				// 1. Setup
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:swap_pop', allocationRule)
				const creationPayload = compile({ componentA: {} })

				// Create two entities in the same chunk
				instantiate(creationPayload, 1)
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const entities = getEntities(chunkId).slice(0, 2)
				const entityToMove = entities[0] // at index 0
				const entityToSwap = entities[1] // at index 1

				// 2. Set state: select the entity to move, but not the one to be swapped.
				entityMaskManager.setBitById(selectedMaskId, entityToMove)

				// Verify initial state
				const scratchBuffer = createScratchBuffer()
				let selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(1)
				expect(scratchBuffer[0]).toBe(0) // Index of entityToMove

				// 3. Force an archetype move on the first entity
				const addPayload = compile({ componentB: {} })
				addComponent(entityToMove, addPayload)
				flush()

				// 4. Verification
				// The old chunk now contains only the swapped entity, which has been moved to index 0.
				// Its bit should be CLEAR, as it was never set. The bug would cause it to inherit
				// the SET bit from the moved entity's old slot.
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(0, 'State bit for swapped entity should be clear')
			})

			it('should preserve state for a swapped entity and clear the old slot', () => {
				cleanup()

				// 1. Setup
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:swap_preserve', allocationRule)
				const creationPayload = compile({ componentA: {} })

				// Create two entities in the same chunk
				instantiate(creationPayload, 1)
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const entities = getEntities(chunkId).slice(0, 2)
				const entityToDestroy = entities[0] // at index 0
				const entityToSwap = entities[1] // at index 1

				// 2. Set state: select the entity that will be swapped.
				entityMaskManager.setBitById(selectedMaskId, entityToSwap)

				// Verify initial state
				const scratchBuffer = createScratchBuffer()
				let selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)

				expect(selectedCount).toBe(1, 'Initial state should have one selected entity')
				expect(scratchBuffer[0]).toBe(1, 'Initially selected entity should be at index 1')

				// 3. Destroy the first entity, causing the second to be swapped into its place.
				destroyEntity(entityToDestroy)
				flush()

				// 4. Verification after swap
				// The swapped entity is now at index 0. Its bit should be set.
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(1, 'State bit for swapped entity should be preserved at new index')
				expect(scratchBuffer[0]).toBe(0, 'Swapped entity should now be at index 0')

				// 5. Create a new entity. It will occupy the old slot of the swapped entity (index 1).
				instantiate(creationPayload, 1)
				flush()

				// 6. Verification after new entity creation
				// The new entity should NOT have the bit set. The bug would cause it to inherit the stale bit.
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)

				expect(selectedCount).toBe(1, 'New entity should not inherit stale state bit from old slot')
				expect(getChunkSize(chunkId)).toBe(2)
			})

			it('should preserve state when an entity moves to a new chunk', () => {
				cleanup()

				// 1. Setup
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:move_selected', allocationRule)
				const creationPayload = compile({ componentA: {} })
				const entityPlaceholder = instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const entityId = query.getSingleEntity()
				const oldLocation = getEntityLocation(entityId)
				expect(oldLocation).toBeDefined()

				// 2. Set state on the entity in its original chunk
				entityMaskManager.setBitById(selectedMaskId, entityId)
				const scratchBuffer = createScratchBuffer()
				const initialCount = entityMaskManager.getIndicesFromMask(selectedMaskId, oldLocation.chunkId, scratchBuffer)
				expect(initialCount).toBe(1)

				// 3. Force an archetype move by adding a component
				const addPayload = compile({ componentB: {} })
				addComponent(entityId, addPayload)
				flush()

				// 4. Verification
				const newLocation = getEntityLocation(entityId)
				expect(newLocation).toBeDefined()
				expect(newLocation.chunkId).not.toBe(oldLocation.chunkId, 'Entity should have moved to a new chunk')

				// The bit should have been copied to the new chunk's mask
				const newCount = entityMaskManager.getIndicesFromMask(selectedMaskId, newLocation.chunkId, scratchBuffer)
				expect(newCount).toBe(1, 'State bit should be preserved after moving chunks')
				expect(scratchBuffer[0]).toBe(newLocation.indexInChunk)

				// The old chunk's mask should now be empty
				const oldCount = entityMaskManager.getIndicesFromMask(selectedMaskId, oldLocation.chunkId, scratchBuffer)
				expect(oldCount).toBe(0, 'State bit should be cleared from the old chunk after a move')
			})

			it('should clear state mask bits when defining component is removed', () => {
				cleanup()

				// 1. Setup: entity with maskTestComponent, set the isMaskTestEnabled mask bit.
				const { maskTestComponent } = ecs.getComponentIDs()

				// Ensure the mask exists (it might not have been created during init if
				// MaskDefinitions.js loaded before maskTestComponent was registered).
				let maskId = entityMaskManager.getMaskIdByName('isMaskTestEnabled')
				if (maskId === undefined) {
					maskId = entityMaskManager.createMask('isMaskTestEnabled', { with: [maskTestComponent] })
					entityMaskManager.componentToEnableMaskId.set(maskTestComponent, maskId)
				}

				const entityId = ecs.createEntity({ maskTestComponent: {} })
				flush()

				const oldLocation = getEntityLocation(entityId)
				entityMaskManager.setBit(maskId, oldLocation.chunkId, oldLocation.indexInChunk)
				flush()

				expect(entityMaskManager.isBitSet(maskId, oldLocation.chunkId, oldLocation.indexInChunk)).toBe(true)

				// 2. Action: remove maskTestComponent -> archetype move. handleEntityMoved copies ALL mask bits,
				// including isMaskTestEnabled, to the new location. Our cleanup must clear it since maskTestComponent
				// is no longer present on the entity.
				ecs.removeComponent(entityId, 'maskTestComponent')
				flush()

				// Verify component is actually gone.
				expect(ecs.hasComponent(entityId, 'maskTestComponent')).toBe(false)

				const newLocation = getEntityLocation(entityId)

				// The mask bit for the removed component type must NOT linger at the new location.
				// Because the bit was set before the removal, `handleEntityMoved` allocates the bitmap
				// at the new chunk (isSet=true path) and copies the bit; `_clearRemovedComponentMaskBits`
				// then clears it. With lazy allocation an unallocated bitmap reads as false instead of
				// throwing, so the `if` branch is the expected outcome here.
				const maskSet = entityMaskManager.maskSets[maskId]
				if (maskSet && maskSet.masksByChunk[newLocation.chunkId]) {
					expect(entityMaskManager.isBitSet(maskId, newLocation.chunkId, newLocation.indexInChunk)).toBe(false)
				} else {
					// Lazy allocation: unallocated bitmap -> bit is false, not a TypeError.
					expect(entityMaskManager.isBitSet(maskId, newLocation.chunkId, newLocation.indexInChunk)).toBe(false)
				}
			})

			it('should prevent stale state when a slot is recycled after a move', () => {
				cleanup()

				// --- ARRANGE ---
				// 1. Create a state mask and a payload for our test entities.
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:stale_state', allocationRule)
				const creationPayload = compile({ componentA: {} })

				// 2. Create Entity A and set its state.
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const entityA = query.getSingleEntity()
				const oldLocation = getEntityLocation(entityA)
				const scratchBuffer = createScratchBuffer()

				setBit(selectedMaskId, oldLocation.chunkId, oldLocation.indexInChunk)
				let selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, oldLocation.chunkId, scratchBuffer)
				expect(selectedCount).toBe(1, 'Entity A should initially be selected')

				// --- ACT ---
				// 3. Move Entity A to a new archetype. This vacates its slot. The `handleEntityMoved`
				// hook is responsible for clearing the bit at this now-stale location.
				const addPayload = compile({ componentB: {} })
				addComponent(entityA, addPayload)
				flush()

				// 4. Create Entity B. It should recycle the chunk and slot just vacated by A.
				instantiate(creationPayload, 1)
				flush()

				// --- ASSERT ---
				// 5. Verify that Entity B did NOT inherit the stale state.
				const queryB = getQuery({ with: [componentA], without: [componentB] }) // Query for entity B
				const entityB = queryB.getSingleEntity()
				expect(entityB).toBeDefined()

				const locationB = getEntityLocation(entityB)
				// The bug would be that selectedCount is 1 here.
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, locationB.chunkId, scratchBuffer)
				expect(selectedCount).toBe(
					0,
					'New entity B should not inherit the stale "selected" state from the recycled slot',
				)
			})

			it('should not inherit stale state when a slot is reused after a move from a non-empty chunk', () => {
				cleanup()

				// 1. Setup
				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:stale_state_swap', allocationRule)
				const creationPayload = compile({ componentA: {} })

				// 2. Create two entities in the same chunk.
				instantiate(creationPayload, 1) // Entity A at index 0
				instantiate(creationPayload, 1) // Entity B at index 1
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const entities = getEntities(chunkId).slice(0, 2)
				const entityToMove = entities[1] // The entity at the END of the list.

				// 3. Set the state on the entity we are about to move.
				entityMaskManager.setBitById(selectedMaskId, entityToMove)
				const scratchBuffer = createScratchBuffer()
				let selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(selectedCount).toBe(1, 'Entity to move should be selected')
				expect(scratchBuffer[0]).toBe(1, 'Selected entity should be at index 1')

				// 4. Move the second entity. This vacates slot 1 without a swap.
				// The chunk is NOT destroyed. Its mask buffer persists.
				const addPayload = compile({ componentB: {} })
				addComponent(entityToMove, addPayload)
				flush()

				// 5. Create a new entity (C). It will reuse the slot at index 1.
				instantiate(creationPayload, 1)
				flush()

				// 6. Verification
				// If the bit at index 1 was not cleared by handleEntitiesMoved, the new entity
				// at that slot would inherit the stale "selected" state.
				selectedCount = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(getChunkSize(chunkId)).toBe(2, 'Chunk should now contain two entities')
				expect(selectedCount).toBe(0, 'No entities should be selected after the move and recreation')
			})
		})

		// --- LAZY ALLOCATION TESTS ---
		describe('Lazy Allocation', () => {
			it('should not allocate a bitmap until the first bit is set', () => {
				cleanup()

				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:lazy_no_alloc_until_write', allocationRule)
				const creationPayload = compile({ componentA: {} })
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]

				// No bitmap should exist yet.
				const maskSet = entityMaskManager.maskSets[selectedMaskId]
				expect(maskSet.masksByChunk[chunkId]).toBeUndefined()

				// Set a bit -> bitmap should now exist.
				const entities = getEntities(chunkId).slice(0, 1)
				const location = getEntityLocation(entities[0])
				entityMaskManager.setBit(selectedMaskId, location.chunkId, location.indexInChunk)
				expect(maskSet.masksByChunk[chunkId]).toBeDefined()
			})

			it('should return 0 from getIndicesFromMask for a chunk where the mask was never allocated', () => {
				cleanup()

				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:lazy_get_unallocated', allocationRule)
				const creationPayload = compile({ componentA: {} })
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const scratchBuffer = createScratchBuffer()

				// Never set any bit for this mask in this chunk.
				const count = entityMaskManager.getIndicesFromMask(selectedMaskId, chunkId, scratchBuffer)
				expect(count).toBe(0)
			})

			it('should return false from isBitSet for a chunk where the mask was never allocated', () => {
				cleanup()

				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:lazy_isbit_unallocated', allocationRule)
				const creationPayload = compile({ componentA: {} })
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const entities = getEntities(chunkId).slice(0, 1)
				const location = getEntityLocation(entities[0])

				expect(entityMaskManager.isBitSet(selectedMaskId, location.chunkId, location.indexInChunk)).toBe(false)
			})

			it('should not throw when clearing a bit on an unallocated chunk mask', () => {
				cleanup()

				const allocationRule = { with: [componentA] }
				const selectedMaskId = entityMaskManager.createMask('bitmask_test:lazy_clear_unallocated', allocationRule)
				const creationPayload = compile({ componentA: {} })
				instantiate(creationPayload, 1)
				flush()

				const query = getQuery({ with: [componentA] })
				const chunkId = query.getChunks()[0]
				const entities = getEntities(chunkId).slice(0, 1)
				const location = getEntityLocation(entities[0])

				// Clearing an unset bit on an unallocated bitmap is a no-op.
				expect(() => {
					entityMaskManager.clearBit(selectedMaskId, location.chunkId, location.indexInChunk)
				}).not.toThrow()
			})
		})

		// --- COMMON PATTERN TESTS ---
		describe('Common Patterns', () => {
			it('should handle enable/disable state for a component', () => {
				cleanup()
				// After cleanup(), we must re-register all declarative masks.
				entityMaskManager.registerDeclarativeMasks()

				// 2. Create an entity. By default, its bit is not set, so it's "disabled".
				const payload = compile({ maskTestComponent: {} })
				instantiate(payload, 1) // This returns a placeholder, don't store it.
				flush()

				const query = getQuery({ with: [maskTestComponent] })
				const entityId = query.getSingleEntity() // Get the REAL entity ID after the flush.
				expect(entityId).toBeDefined('Test entity should be found after creation.')

				const chunkId = query.getChunks()[0]
				const location = getEntityLocation(entityId)
				const scratchBuffer = createScratchBuffer()

				// 3. Verification: Initially disabled.
				let enabledCount = getEnabled(chunkId, maskTestComponent, scratchBuffer)
				expect(enabledCount).toBe(0, 'Entity should be disabled by default')

				// 4. Action: Enable the component on the entity.
				enableComponentById(entityId, maskTestComponent)

				// 5. Verification: Now enabled.
				enabledCount = getEnabled(chunkId, maskTestComponent, scratchBuffer)
				expect(enabledCount).toBe(1, 'Entity should be enabled after calling enable()')
				expect(scratchBuffer[0]).toBe(location.indexInChunk)

				// 6. Action: Disable the component on the entity.
				disableComponentById(entityId, maskTestComponent)

				// 7. Verification: Disabled again.
				enabledCount = getEnabled(chunkId, maskTestComponent, scratchBuffer)
				expect(enabledCount).toBe(0, 'Entity should be disabled after calling disable()')
			})
		})

		// --- ERROR HANDLING TESTS ---
		describe('Error Handling', () => {
			it('should throw a TypeError when enabling a non-enableable component', () => {
				cleanup()
				// componentB is not 'isEnableable'
				const payload = compile({ componentB: {} })
				const entityId = instantiate(payload, 1)
				flush()

				// Test ById API
				expect(() => {
					enableComponentById(entityId, componentB)
				}).toThrow(TypeError)

				// Test non-ID API
				const location = getEntityLocation(entityId)
				expect(() => {
					enableComponent(location.chunkId, location.indexInChunk, componentB)
				}).toThrow(TypeError)
			})

			it('should throw a TypeError when disabling a non-enableable component', () => {
				cleanup()
				const payload = compile({ componentB: {} })
				const entityId = instantiate(payload, 1)
				flush()

				// Test ById API
				expect(() => {
					disableComponentById(entityId, componentB)
				}).toThrow(TypeError)

				// Test non-ID API
				const location = getEntityLocation(entityId)
				expect(() => {
					disableComponent(location.chunkId, location.indexInChunk, componentB)
				}).toThrow(TypeError)
			})

			it('should throw a TypeError when getting enabled indices for a non-enableable component', () => {
				cleanup()
				// componentB is not 'isEnableable'
				const payload = compile({ componentB: {} })
				instantiate(payload, 1)
				flush()

				const chunkId = getQuery({ with: [componentB] }).getChunks()[0]
				const scratchBuffer = createScratchBuffer()

				expect(() => {
					getEnabled(chunkId, componentB, scratchBuffer)
				}).toThrow(TypeError)
			})

			it('should throw a TypeError when checking if a non-enableable component is enabled', () => {
				cleanup()
				// componentB is not 'isEnableable'
				const payload = compile({ componentB: {} })
				const entityId = instantiate(payload, 1)
				flush()

				const location = getEntityLocation(entityId)

				expect(() => {
					isComponentEnabled(location.chunkId, location.indexInChunk, componentB)
				}).toThrow(TypeError)
			})
		})
	})

	testManager.runAllTests()
}

ecs.registerTask({
	name: 'EntityMaskManagerTest',
	frequency: 'init',
	type: 'main_thread',
	function: runEntityMaskManagerTests,
})
