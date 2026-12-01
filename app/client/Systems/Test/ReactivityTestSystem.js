const { engine } = await import(`@client/Engine.js`)
const { ecs, testManager } = engine.getManagers()
const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

import * as Schema from '@managers/ComponentManager/ComponentSchema.js'
import { ecs as ECS } from '@managers/EntityManager/ECS.js'

import {
	compile,
	instantiate,
	instantiateSilent,
	getQuery,
	getChunkSize,
	getEntities,
	getComponentData,
	addComponent,
	addComponentSilent,
	removeComponent,
	setComponent,
	setComponents,
	setComponentSilent,
	setComponentsSilent,
	destroyEntity,
	createScratchBuffer,
	flush,
	getDirty,
} from '@core/systemAPI.js'

const { trackedTestComponent, componentA, componentB, componentC } = ecs.getComponentIDs()

/**
 * A stateful test system for the engine's core reactivity features.
 * It validates that queries with `modified`, `added`, and `removed` clauses
 * correctly identify changes across multiple frames.
 */

let testPhase = 'INIT'
let immediateTestPhase = 'INIT'
let testEntityId = null
let immediateTestEntityId = null
let silentTestEntityId = null
let poolingTestPhase = 'INIT'
let poolingTestEntityId = null
let poolingTestComplete = false
let silentTestPhase = 'INIT'
let silentTestComplete = false
let testComplete = false
let immediateTestComplete = false

let resolveTest = null
let resolveImmediateTest = null
let resolvePoolingTest = null
let resolveSilentTest = null

let modifiedQuery = null
let creationAddedQuery = null
let addedQuery = null
let removedQuery = null
let combinedQuery = null
let addCompAPayload = null
let modificationPayload = null
let silentModificationPayload = null
let combinedModificationPayload = null
let addedCQuery = null
let removedAQuery = null
let initQuery = null
let addCompCPayload = null
let immediateAddedQuery = null
let immediateModifiedQuery = null
let immediateRemovedQuery = null
let immediateInitQuery = null
let silentCreationQuery = null
let silentAddedQuery = null
let silentModifiedQuery = null
let poolTag = null
let poolingTestActiveQuery = null
let poolingTestPooledQuery = null
let poolingTestModifiedQuery = null
let setTrackedValuePayload = null
let resetTrackedValuePayload = null
let addPoolTagPayload = null

function initReactivityTest() {
	// The query used for iteration is reactive, for broad-phase filtering.
	modifiedQuery = getQuery({ with: [trackedTestComponent], modified: [trackedTestComponent] })

	// A specific query to test if `added` is triggered on creation.
	creationAddedQuery = getQuery({ with: [trackedTestComponent], added: [trackedTestComponent] })

	addedQuery = getQuery({ with: [trackedTestComponent, componentA], added: [componentA] })
	removedQuery = getQuery({ with: [trackedTestComponent], removed: [componentC] })
	combinedQuery = getQuery({
		with: [trackedTestComponent], // Isolate from immediate test
		modified: [trackedTestComponent],
		added: [componentA],
		removed: [componentC],
	})

	// Payloads for our test operations
	addCompAPayload = compile({ componentA: {} })
	modificationPayload = compile({ trackedTestComponent: { value: 1 } })
	silentModificationPayload = compile({ trackedTestComponent: { value: 2 } })
	combinedModificationPayload = compile({ trackedTestComponent: { value: 3 } })

	// Queries for combined structural change tests
	addedCQuery = getQuery({ with: [trackedTestComponent, componentC], added: [componentC] })
	removedAQuery = getQuery({ with: [trackedTestComponent], removed: [componentA] })

	// A query to find the entity after its initial creation.
	initQuery = getQuery({ with: [trackedTestComponent, componentC] })
	addCompCPayload = compile({ componentC: {} })

	// --- Immediate Test Queries (isolated with componentA) ---
	immediateAddedQuery = getQuery({ with: [componentA, componentB], added: [componentB] })
	immediateModifiedQuery = getQuery({ with: [componentA], modified: [componentA] })
	immediateRemovedQuery = getQuery({ with: [componentA], removed: [componentC] })
	immediateInitQuery = getQuery({ with: [componentA, componentC], added: [componentA] })

	// --- Silent Test Queries ---
	silentCreationQuery = getQuery({ with: [trackedTestComponent], without: [componentA] })
	silentAddedQuery = getQuery({ with: [trackedTestComponent, componentA], added: [componentA] })
	silentModifiedQuery = getQuery({ with: [trackedTestComponent], modified: [trackedTestComponent] })

	// --- Pooling Test Queries & Payloads ---
	poolTag = componentA // Use componentA as our "isPooled" tag.
	// Add componentB as a permanent tag to isolate this test's entity.
	poolingTestActiveQuery = getQuery({ with: [trackedTestComponent, componentB], without: [poolTag] })
	poolingTestPooledQuery = getQuery({ with: [trackedTestComponent, componentB, poolTag] })
	poolingTestModifiedQuery = getQuery({
		with: [trackedTestComponent, componentB],
		without: [poolTag],
		modified: [trackedTestComponent],
	})

	setTrackedValuePayload = compile({ trackedTestComponent: { value: 999 } })
	resetTrackedValuePayload = compile({ trackedTestComponent: { value: 0 } })
	const poolTagName = Schema.componentNames[poolTag]
	addPoolTagPayload = compile({ [poolTagName]: {} })

	// Run the test suite via the TestManager
	describe('Reactivity API (Deferred)', () => {
		it('should correctly react to deferred component changes across multiple ticks', async () => {
			// This single 'it' block will be driven by the update loop.
			// We'll await a promise that resolves when the test state machine finishes.
			await new Promise(resolve => {
				resolveTest = resolve
			})
		})
	})

	describe('Reactivity API (Immediate Mode)', () => {
		it('should correctly react to immediate-mode component changes across multiple ticks', async () => {
			await new Promise(resolve => {
				resolveImmediateTest = resolve
			})
		})
	})

	describe('Reactivity API (Silent Operations)', () => {
		it('should not trigger reactivity for silent commands', async () => {
			await new Promise(resolve => {
				resolveSilentTest = resolve
			})
		})
	})

	describe('Reactivity API (Pooling Simulation)', () => {
		it('should correctly reset state on reactivation from pool', async () => {
			await new Promise(resolve => {
				resolvePoolingTest = resolve
			})
		})
	})

	describe('Reactivity API (Structural Change & Swapping)', () => {
		it('should preserve dirty flags on swapped entities during a structural change', async () => {
			// This test specifically targets a bug where a deferred `addComponent`
			// causes a swap that loses the dirty flag of the swapped entity.

			// A full reset is crucial for test isolation to prevent stale state from
			// other tests (like different chunk capacities) from causing errors.
			ecs.destroyAll()
			// After a full reset, we must re-register the declarative masks.
			ecs.entityMaskManager.registerDeclarativeMasks()
			flush()

			// Get the current version from the game loop to make the test realistic.
			const lastVersionBeforeAction = ecs.systemManager.scheduler.globalVersion
			const versionOfAction = lastVersionBeforeAction + 1

			// 1. Setup: Create two entities in the same chunk.
			const payload = compile({ trackedTestComponent: { value: 0 } })
			instantiate(payload, 1) // This will be at index 0, the one we move.
			instantiate(payload, 1) // This will be at index 1, the one we swap and test.
			flush(versionOfAction) // Flush with a version to ensure consistency

			// Make the query specific to the archetype *before* the structural change.
			const query = getQuery({ with: [trackedTestComponent], without: [componentA] })
			const chunkIds = query.getChunks()
			expect(chunkIds.length).toBe(1, 'Expected all test entities to be in a single chunk.')
			const chunkId = chunkIds[0]

			// Ensure we have the correct number of entities before proceeding.
			const initialSize = getChunkSize(chunkId)
			expect(initialSize).toBe(2, 'Chunk should contain exactly 2 entities before the test action.')

			const entities = getEntities(chunkId) // Correctly get entities from the chunk
			const entityToMove = entities[0] // Entity at index 0
			const entityToSwapAndTest = entities[1] // Entity at index 1

			// 2. Action: Mark the entity that will be swapped as dirty.
			// Then, in the same frame, trigger a structural change on the *other* entity.
			ecs.entityManager.markEntityDirtyById(entityToSwapAndTest, trackedTestComponent, versionOfAction)
			addComponent(entityToMove, addCompAPayload)
			flush(versionOfAction)

			// 3. Verification: The `addComponent` moved entityToMove. entityToSwapAndTest was
			// swapped into its place (index 0). The dirty flag must be preserved.

			// The verification must use the narrow-phase API (`getDirty`) because the test
			// only used the narrow-phase marking API (`markEntityDirtyById`). The broad-phase
			// `modified:` query will not find this change, which is expected behavior.

			// The original chunk still exists and contains the swapped entity.
			const finalChunkIds = query.getChunks()
			expect(finalChunkIds.length).toBe(1, 'The original chunk should still exist and match the query.')
			expect(finalChunkIds[0]).toBe(chunkId, 'The chunk ID should be the same.')

			const scratchBuffer = createScratchBuffer()
			const dirtyCount = ecs.entityManager.getDirty(
				chunkId,
				trackedTestComponent,
				lastVersionBeforeAction,
				versionOfAction,
				scratchBuffer,
			)
			expect(dirtyCount).toBe(1, 'Narrow-phase should find the dirty swapped entity in its original chunk')
			expect(scratchBuffer[0]).toBe(0, 'The dirty entity should now be at index 0 after the swap')
		})

		it('should not transfer a dirty flag to a clean swapped entity', async () => {
			// This test specifically targets a bug where a clean entity, when swapped
			// into a dirty slot, would incorrectly inherit the dirty flag.

			ecs.destroyAll()
			// After a full reset, we must re-register the declarative masks.
			ecs.entityMaskManager.registerDeclarativeMasks()
			flush()

			const lastVersionBeforeAction = ecs.systemManager.scheduler.globalVersion
			const versionOfAction = lastVersionBeforeAction + 1

			// 1. Setup: Create two entities in the same chunk.
			// Use instantiateSilent to ensure the entities start in a truly clean state,
			// which is the premise of this specific test.
			const payload = compile({ trackedTestComponent: { value: 0 } })
			instantiateSilent(payload, 1) // This will be at index 0, the one we mark dirty and move.
			instantiateSilent(payload, 1) // This will be at index 1, the clean one we will swap.
			flush() // Flush creation

			const query = getQuery({ with: [trackedTestComponent], without: [componentA] })
			const chunkIds = query.getChunks()
			expect(chunkIds.length).toBe(1, 'Expected all test entities to be in a single chunk.')
			const chunkId = chunkIds[0]

			const initialSize = getChunkSize(chunkId)
			expect(initialSize).toBe(2, 'Chunk should contain exactly 2 entities before the test action.')

			const entities = getEntities(chunkId)
			const entityToMarkAndMove = entities[0] // Entity at index 0
			const cleanEntityToSwap = entities[1] // Entity at index 1

			// 2. Action: Mark the first entity as dirty. Then, in the same frame, trigger a structural change on it.
			ecs.entityManager.markEntityDirtyById(entityToMarkAndMove, trackedTestComponent, versionOfAction)
			addComponent(entityToMarkAndMove, addCompAPayload)
			flush(versionOfAction)

			// 3. Verification: The `addComponent` moved `entityToMarkAndMove`. `cleanEntityToSwap` was
			// swapped into its place (index 0). The dirty flag from the slot must NOT be inherited.
			const scratchBuffer = createScratchBuffer()
			const dirtyCount = ecs.entityManager.getDirty(
				chunkId,
				trackedTestComponent,
				lastVersionBeforeAction,
				versionOfAction,
				scratchBuffer,
			)

			// The bug would cause dirtyCount to be 1. The correct behavior is 0.
			expect(dirtyCount).toBe(0, 'A clean entity swapped into a dirty slot should not inherit the dirty flag.')
		})

		it('should not transfer a dirty flag to a new entity in a recycled end-of-chunk slot', async () => {
			// This test targets the specific case where an entity at the end of a chunk
			// is removed, and its slot is later recycled by a new entity. The new entity
			// must not inherit the old one's dirty state.

			ecs.destroyAll()
			ecs.entityMaskManager.registerDeclarativeMasks()
			flush()

			const lastVersionBeforeAction = ecs.systemManager.scheduler.globalVersion
			const versionOfAction = lastVersionBeforeAction + 1

			// 1. Setup: Create two entities in the same chunk.
			const payload = compile({ trackedTestComponent: { value: 0 } })
			instantiateSilent(payload, 1) // Entity A at index 0
			instantiateSilent(payload, 1) // Entity B at index 1 (the one we'll destroy)
			flush()

			const query = getQuery({ with: [trackedTestComponent] })
			const chunkId = query.getChunks()[0]
			expect(getChunkSize(chunkId)).toBe(2, 'Chunk should contain 2 entities before action.')

			const entities = getEntities(chunkId)
			const entityToDestroy = entities[1] // The entity at the end of the chunk

			// 2. Action: Mark the last entity as dirty, then destroy it in the same frame.
			ecs.entityManager.markEntityDirtyById(entityToDestroy, trackedTestComponent, versionOfAction)
			destroyEntity(entityToDestroy)
			flush(versionOfAction)

			// 3. Action: Create a new, clean entity. It should recycle the slot at index 1.
			instantiateSilent(payload, 1)
			flush()

			// 4. Verification: The new entity at index 1 must be clean.
			const scratchBuffer = createScratchBuffer()
			const dirtyCount = ecs.entityManager.getDirty(
				chunkId,
				trackedTestComponent,
				lastVersionBeforeAction,
				versionOfAction,
				scratchBuffer,
			)
			expect(dirtyCount).toBe(0, 'A new entity in a recycled end-of-chunk slot should not inherit the dirty flag.')
		})

		it('should preserve a dirty flag when an unrelated setComponent is processed in the same frame', async () => {
			// This test simulates a system directly marking an entity dirty (like HealthSystem),
			// while another system queues a `setComponent` command for a different entity
			// in the same frame (like CursorSystem). It ensures the deferred command
			// processing doesn't interfere with the immediate dirty flag.
			ecs.destroyAll()
			// After a full reset, we must re-register the declarative masks.
			ecs.entityMaskManager.registerDeclarativeMasks()
			flush()

			const lastVersionBeforeAction = ecs.systemManager.scheduler.globalVersion
			const versionOfAction = lastVersionBeforeAction + 1

			// 1. Setup: Create two entities in the same chunk.
			const payload = compile({ trackedTestComponent: { value: 0 } })
			instantiate(payload, 1) // This will be entity A,
			instantiate(payload, 1) // This will be entity B
			flush()

			const query = getQuery({ with: [trackedTestComponent] })
			const chunkId = query.getChunks()[0]
			const entities = getEntities(chunkId)
			const entityA_toMark = entities[0]
			const entityB_toSet = entities[1]

			// 2. Action: Mark entity A dirty directly. Queue a setComponent for entity B.
			ecs.entityManager.markEntityDirtyById(entityA_toMark, trackedTestComponent, versionOfAction)

			const setPayload = compile({ trackedTestComponent: { value: 99 } })
			setComponent(entityB_toSet, setPayload)

			// 3. Flush commands.
			flush(versionOfAction)

			// 4. Verification: Check for dirty entities in the next "tick".
			const scratchBuffer = createScratchBuffer()
			const dirtyCount = ecs.entityManager.getDirty(
				chunkId,
				trackedTestComponent,
				lastVersionBeforeAction,
				versionOfAction,
				scratchBuffer,
			)

			// We expect 2 dirty entities: one from markEntityDirtyById, one from setComponent.
			expect(dirtyCount).toBe(2, 'Should find both the directly marked and the setComponent-marked entities')
		})
	})

	testManager.runAllTests()
}

function updateReactivityTest() {
	// Run state machines concurrently, but only if their test has been started by the test runner.
	if (resolveTest) {
		_runDeferredTest()
	}
	if (resolveImmediateTest) {
		_runImmediateTest()
	}
	if (resolvePoolingTest) {
		_runPoolingTest()
	}
	if (resolveSilentTest) {
		_runSilentTest()
	}
}

function _runPoolingTest(lastVersion, currentVersion) {
	if (poolingTestComplete) return

	switch (poolingTestPhase) {
		case 'INIT': {
			// Create an entity with a non-zero value to simulate a projectile that has flown some distance.
			const payload = compile({
				trackedTestComponent: { value: 12345 },
				componentB: {}, // Add the permanent tag for isolation.
			})
			instantiate(payload, 1)
			poolingTestPhase = 'INIT_CHECK'

			break
		}

		case 'INIT_CHECK': {
			// Find the entity and verify its initial state.
			const entityId = poolingTestActiveQuery.getSingleEntity()

			poolingTestEntityId = entityId
			const data = ECS.getComponent(poolingTestEntityId, 'trackedTestComponent')
			expect(data.value).toBe(12345, '[PoolingTest] Initial value should be 12345')

			poolingTestPhase = 'DEACTIVATE'
			break
		}

		case 'DEACTIVATE': {
			// "Pool" the entity by adding the tag component. This is a structural change.
			addComponent(poolingTestEntityId, addPoolTagPayload)
			poolingTestPhase = 'DEACTIVATE_CHECK'
			break
		}

		case 'DEACTIVATE_CHECK': {
			// The addComponent command was flushed at the end of the previous frame.
			// The entity should have moved from the active query to the pooled query.
			const pooledEntity = poolingTestPooledQuery.getSingleEntity()
			expect(pooledEntity).toBe(
				poolingTestEntityId,
				'[PoolingTest] Entity should be in the pooled query after structural change',
			)

			// Verify the value is still the old, stale value.
			const pooledData = ECS.getComponent(poolingTestEntityId, 'trackedTestComponent')
			expect(pooledData.value).toBe(12345, '[PoolingTest] Pooled value should still be 12345')

			poolingTestPhase = 'REACTIVATE'
			break
		}

		case 'REACTIVATE': {
			removeComponent(poolingTestEntityId, poolTag)
			setComponents(poolingTestEntityId, resetTrackedValuePayload)
			poolingTestPhase = 'REACTIVATE_CHECK'
			break
		}

		case 'REACTIVATE_CHECK': {
			// The removeComponent and setComponents commands were flushed at the end of the previous frame.
			// The entity should now be back in the 'active' query.
			const reactivatedEntity = poolingTestActiveQuery.getSingleEntity()

			// Now that the structural change is complete, the entity is in the active query.
			expect(reactivatedEntity).toBe(
				poolingTestEntityId,
				'[PoolingTest] Entity should be in the active query after reactivation',
			)

			// Verify that the reactive query detected the change.
			const modifiedChunks = poolingTestModifiedQuery.getChunks()
			expect(modifiedChunks.length).toBe(
				1,
				'[PoolingTest] Reactive query should detect modification after reactivation',
			)

			// Verify the component's value was reset by the setComponents command.
			const finalData = ECS.getComponent(poolingTestEntityId, 'trackedTestComponent')
			expect(finalData.value).toBe(0, '[PoolingTest] Reactivated value should be reset to 0')

			poolingTestPhase = 'COMPLETE'
			break
		}

		case 'COMPLETE': {
			poolingTestComplete = true
			ECS.destroyEntity(poolingTestEntityId)
			resolvePoolingTest()
			break
		}
	}
}

function _runDeferredTest() {
	if (testComplete) return
	switch (testPhase) {
		case 'INIT':
			// On the first run, create the entity to be tested.
			// It starts with componentA and componentC.
			const creationPayload = compile({
				trackedTestComponent: { value: 0 },
				componentC: {},
			})
			// Queue the creation command. Don't store the placeholder, we'll find the real entity next frame.
			instantiate(creationPayload, 1)
			testPhase = 'INIT_CHECK'
			break

		case 'INIT_CHECK':
			// The entity was created at the end of the last frame. Find it now.
			const realEntityId = initQuery.getSingleEntity()

			testEntityId = realEntityId
			const location = ECS.getEntityLocation(realEntityId)
			expect(location).toBeDefined()

			// Test that createEntity marks trackable components as dirty for BROAD-PHASE queries.
			// The entity was created at the end of the 'lastTick' frame. We are now in 'currentTick'.
			const createdChunks = modifiedQuery.getChunks()
			expect(createdChunks.length).toBe(
				1,
				'[Deferred] createEntity should mark trackable component as dirty on the creation tick (broad-phase)',
			)
			expect(createdChunks[0]).toBe(location.chunkId)

			// Verify NARROW-PHASE dirty marking on creation.

			const scratch = createScratchBuffer()
			const dirtyCount = getDirty(location.chunkId, trackedTestComponent, scratch)
			expect(dirtyCount).toBe(
				1,
				`[Deferred] createEntity should mark trackable component as dirty on the creation tick (narrow-phase).`,
			)
			expect(scratch[0]).toBe(location.indexInChunk)

			expect(creationAddedQuery.getChunks().length).toBe(
				1,
				'[Deferred] createEntity should trigger `added:` query on creation tick',
			)
			testPhase = 'QUIET_CHECK'
			break

		case 'QUIET_CHECK':
			expect(testEntityId).toBeDefined('[Deferred] Entity should have been found in INIT_CHECK')
			// On the next tick, assert that no reactive queries match.
			// The entity exists, but no changes have occurred in this tick's range.
			const modifiedChunks = modifiedQuery.getChunks() // Already correct
			// The reactive query's broad-phase check is sufficient here.
			expect(modifiedChunks.length).toBe(0, 'modifiedQuery should be empty on quiet tick')
			expect(addedQuery.getChunks().length).toBe(0, 'addedQuery should be empty on quiet tick')
			expect(removedQuery.getChunks().length).toBe(0, 'removedQuery should be empty on quiet tick')
			expect(combinedQuery.getChunks().length).toBe(0, 'combinedQuery should be empty on quiet tick')

			testPhase = 'PERFORM_MODIFICATION'
			break

		case 'PERFORM_MODIFICATION':
			// Use the default `setComponent` which now handles dirty tracking.
			// The change will be applied at the end of this tick (`currentTick`),
			// and we will check for it in the next tick.
			setComponent(testEntityId, modificationPayload)
			testPhase = 'MODIFIED_CHECK'
			break

		case 'MODIFIED_CHECK':
			// The change happened in `lastTick`. We are now in `currentTick`.
			// 1. Broad-phase: Use the reactive query.
			const changedChunks = modifiedQuery.getChunks()
			expect(changedChunks.length).toBe(1, '[Deferred] Broad-phase should detect one changed chunk')

			// 2. Narrow-phase: For each changed chunk, get the specific entities that were dirty in this tick's range.
			let modifiedCountAfterChange = 0
			for (const chunkId of changedChunks) {
				modifiedCountAfterChange += getDirty(chunkId, trackedTestComponent, [])
			}
			expect(modifiedCountAfterChange).toBe(
				1,
				'[Deferred] Narrow-phase should find one changed entity in the dirty chunk',
			)

			expect(addedQuery.getChunks().length).toBe(0, '[Deferred] addedQuery should be empty after modification')
			expect(removedQuery.getChunks().length).toBe(0, '[Deferred] removedQuery should be empty after modification')
			expect(combinedQuery.getChunks().length).toBe(1, '[Deferred] combinedQuery should also detect modification')
			testPhase = 'MODIFIED_QUIET_CHECK'
			break

		case 'MODIFIED_QUIET_CHECK':
			// On the tick after a modification was detected, the broad-phase query should be quiet again.
			const modifiedChunksQuiet = modifiedQuery.getChunks()
			expect(modifiedChunksQuiet.length).toBe(0, '[Deferred] modifiedQuery should be quiet on the tick after reaction')
			testPhase = 'PERFORM_ADD'
			break

		case 'PERFORM_ADD':
			// Use a command to add componentB. This causes an archetype change.
			addComponent(testEntityId, addCompAPayload)
			testPhase = 'ADDED_CHECK'
			break

		case 'ADDED_CHECK':
			// The entity is in a new chunk. Assert that the addedQuery now matches.
			expect(addedQuery.getChunks().length).toBe(1, '[Deferred] addedQuery should detect add')
			expect(removedQuery.getChunks().length).toBe(0, '[Deferred] removedQuery should be empty after add')
			expect(combinedQuery.getChunks().length).toBe(1, '[Deferred] combinedQuery should detect add')
			testPhase = 'ADDED_QUIET_CHECK'
			break

		case 'ADDED_QUIET_CHECK':
			// On the tick after an add was detected, the query should be quiet again.
			expect(addedQuery.getChunks().length).toBe(0, '[Deferred] addedQuery should be quiet on the tick after reaction')
			testPhase = 'PERFORM_REMOVAL'
			break

		case 'PERFORM_REMOVAL':
			// Use a command to remove componentC. This causes another archetype change.
			removeComponent(testEntityId, componentC)
			testPhase = 'REMOVED_CHECK'
			break

		case 'REMOVED_CHECK':
			// The entity is in yet another chunk. Assert that the removedQuery now matches.
			expect(addedQuery.getChunks().length).toBe(0, '[Deferred] addedQuery should be empty after remove')
			expect(removedQuery.getChunks().length).toBe(1, '[Deferred] removedQuery should detect remove')
			expect(combinedQuery.getChunks().length).toBe(1, '[Deferred] combinedQuery should detect remove')
			testPhase = 'REMOVED_QUIET_CHECK'
			break

		case 'REMOVED_QUIET_CHECK':
			// On the tick after a removal was detected, the query should be quiet again.
			expect(removedQuery.getChunks().length).toBe(
				0,
				'[Deferred] removedQuery should be quiet on the tick after reaction',
			)
			testPhase = 'PERFORM_COMBINED_ADD_REMOVE'
			break

		case 'PERFORM_SILENT_MODIFICATION':
			setComponentsSilent(testEntityId, silentModificationPayload)
			testPhase = 'SILENT_CHECK'
			break
		case 'SILENT_CHECK':
			// Assert that no queries reacted to the silent update.
			const silentModChunks = modifiedQuery.getChunks()
			expect(silentModChunks.length).toBe(0, '[Deferred] modifiedQuery should ignore silent update')
			expect(addedQuery.getChunks().length).toBe(0, '[Deferred] addedQuery should be empty after silent update')
			expect(removedQuery.getChunks().length).toBe(0, '[Deferred] removedQuery should be empty after silent update')
			expect(combinedQuery.getChunks().length).toBe(0, '[Deferred] combinedQuery should ignore silent update')

			testPhase = 'COMPLETE'
			break

		case 'PERFORM_COMBINED_ADD_REMOVE':
			// At this point, the entity has [trackedTestComponent, componentB].
			// We will add componentC and remove componentA in the same frame.
			addComponent(testEntityId, addCompCPayload)
			removeComponent(testEntityId, componentA)
			testPhase = 'COMBINED_ADD_REMOVE_CHECK'
			break

		case 'COMBINED_ADD_REMOVE_CHECK':
			// The entity moved to a new chunk. Verify that both events were detected.
			expect(addedCQuery.getChunks().length).toBe(1, '[Deferred] addedCQuery should detect add of C')
			expect(removedAQuery.getChunks().length).toBe(1, '[Deferred] removedAQuery should detect remove of A')
			testPhase = 'PERFORM_MODIFY_AND_ADD'
			break

		case 'PERFORM_MODIFY_AND_ADD':
			// At this point, entity has [trackedTestComponent, componentC].
			// We will modify trackedTestComponent and add componentB in the same frame.
			setComponent(testEntityId, combinedModificationPayload)
			addComponent(testEntityId, addCompAPayload)
			testPhase = 'MODIFY_AND_ADD_CHECK'
			break

		case 'MODIFY_AND_ADD_CHECK':
			// The entity moved. Both the modification and the structural change should be detected.
			// Broad-phase check for modification.
			const modChunks = modifiedQuery.getChunks()
			expect(modChunks.length).toBe(1, '[Deferred] Broad-phase should detect modification during a structural move')

			// Narrow-phase check for the modification.
			let modCount = 0
			for (const chunkId of modChunks) {
				modCount += getDirty(chunkId, trackedTestComponent, [])
			}
			expect(modCount).toBe(1, '[Deferred] Narrow-phase should find one modified entity during a structural move')

			// Broad-phase check for addition
			expect(addedQuery.getChunks().length).toBe(
				1,
				'[Deferred] addedQuery (for B) should detect change during a modification',
			)
			testPhase = 'COMPLETE'
			break

		case 'COMPLETE':
			testComplete = true
			ECS.destroyEntity(testEntityId)
			resolveTest() // Resolve the promise in the 'it' block.
			break
	}
}

function _runSilentTest() {
	if (silentTestComplete) return

	switch (silentTestPhase) {
		case 'INIT': {
			// Test instantiateSilent
			const silentCreationPayload = compile({ trackedTestComponent: { value: 100 } })
			instantiateSilent(silentCreationPayload, 1)
			silentTestPhase = 'CHECK_SILENT_CREATION'
			break
		}

		case 'CHECK_SILENT_CREATION': {
			// The silent creation was flushed last frame.
			// Verify no reactive queries were triggered.
			expect(silentModifiedQuery.getChunks().length).toBe(
				0,
				'[Silent] modifiedQuery should not trigger on instantiateSilent',
			)
			expect(creationAddedQuery.getChunks().length).toBe(
				0,
				'[Silent] addedQuery should not trigger on instantiateSilent',
			)

			// Verify the entity was actually created.
			silentTestEntityId = silentCreationQuery.getSingleEntity()
			expect(silentTestEntityId).toBeDefined()
			const data = ECS.getComponent(silentTestEntityId, 'trackedTestComponent')
			expect(data.value).toBe(100)

			silentTestPhase = 'PERFORM_SILENT_ADD'
			break
		}

		case 'PERFORM_SILENT_ADD': {
			// Test addComponentSilent
			const silentAddPayload = compile({ componentA: {} })
			addComponentSilent(silentTestEntityId, silentAddPayload)
			silentTestPhase = 'CHECK_SILENT_ADD'
			break
		}

		case 'CHECK_SILENT_ADD': {
			// The silent add was flushed last frame.
			expect(silentAddedQuery.getChunks().length).toBe(
				0,
				'[Silent] addedQuery should not trigger on addComponentSilent',
			)
			expect(silentModifiedQuery.getChunks().length).toBe(
				0,
				'[Silent] modifiedQuery should not trigger on addComponentSilent',
			)

			// Verify component was added.
			expect(ECS.hasComponent(silentTestEntityId, 'componentA')).toBe(true)

			silentTestPhase = 'PERFORM_SILENT_SET'
			break
		}

		case 'PERFORM_SILENT_SET': {
			// Test setComponentSilent (deferred)
			const silentSetPayload = compile({ trackedTestComponent: { value: 200 } })
			setComponentSilent(silentTestEntityId, silentSetPayload)
			silentTestPhase = 'CHECK_SILENT_SET'
			break
		}

		case 'CHECK_SILENT_SET': {
			// The silent set was flushed last frame.
			expect(silentModifiedQuery.getChunks().length).toBe(
				0,
				'[Silent] modifiedQuery should not trigger on setComponentSilent',
			)

			// Verify data was changed.
			const setData = ECS.getComponent(silentTestEntityId, 'trackedTestComponent')
			expect(setData.value).toBe(200)

			silentTestPhase = 'COMPLETE'
			break
		}

		case 'COMPLETE': {
			silentTestComplete = true
			ECS.destroyEntity(silentTestEntityId)
			resolveSilentTest()
			break
		}
	}
}

function _runImmediateTest() {
	if (immediateTestComplete) return

	switch (immediateTestPhase) {
		case 'INIT':
			immediateTestEntityId = ECS.createEntity({
				componentA: {},
				componentC: {},
			})
			immediateTestPhase = 'IMMEDIATE_CREATION_CHECK'
			break

		case 'IMMEDIATE_CREATION_CHECK':
			// On the next tick, the creation should be detected.
			expect(immediateInitQuery.getChunks().length).toBe(
				1,
				'[Immediate] immediateInitQuery should detect initial creation',
			)
			expect(immediateModifiedQuery.getChunks().length).toBe(
				1,
				'[Immediate] createEntity should trigger `modified:` query on creation tick',
			)
			// Now that we've found it, update the ID to the real one.
			immediateTestEntityId = immediateInitQuery.getSingleEntity()
			expect(immediateTestEntityId).toBeDefined()
			immediateTestPhase = 'IMMEDIATE_CREATION_QUIET_CHECK'
			break

		case 'IMMEDIATE_CREATION_QUIET_CHECK':
			// On the next tick, the creation queries should be quiet.
			expect(immediateInitQuery.getChunks().length).toBe(
				0,
				'[Immediate] immediateInitQuery should be quiet on the tick after reaction',
			)
			expect(immediateModifiedQuery.getChunks().length).toBe(
				0,
				'[Immediate] immediateModifiedQuery should be quiet on the tick after reaction',
			)
			immediateTestPhase = 'IMMEDIATE_ADD'
			break

		case 'IMMEDIATE_ADD':
			// Add componentB immediately.
			ECS.addComponent(immediateTestEntityId, 'componentB', {})
			immediateTestPhase = 'IMMEDIATE_ADD_CHECK'
			break

		case 'IMMEDIATE_ADD_CHECK':
			// On the next tick, check that the `added` query for componentB fired.
			expect(immediateAddedQuery.getChunks().length).toBe(
				1,
				'[Immediate] immediateAddedQuery should detect immediate add',
			)
			immediateTestPhase = 'IMMEDIATE_ADD_QUIET_CHECK'
			break

		case 'IMMEDIATE_ADD_QUIET_CHECK':
			// On the next tick, the added query should be quiet.
			expect(immediateAddedQuery.getChunks().length).toBe(
				0,
				'[Immediate] immediateAddedQuery should be quiet on the tick after reaction',
			)
			immediateTestPhase = 'IMMEDIATE_REMOVE'
			break

		case 'IMMEDIATE_REMOVE':
			// Remove componentC immediately.
			ECS.removeComponent(immediateTestEntityId, 'componentC')
			immediateTestPhase = 'IMMEDIATE_REMOVE_CHECK'
			break

		case 'IMMEDIATE_REMOVE_CHECK':
			// On the next tick, check that the `removed` query for componentC fired.
			expect(immediateRemovedQuery.getChunks().length).toBe(
				1,
				'[Immediate] immediateRemovedQuery should detect immediate remove',
			)
			immediateTestPhase = 'IMMEDIATE_REMOVE_QUIET_CHECK'
			break

		case 'IMMEDIATE_REMOVE_QUIET_CHECK':
			// On the next tick, the removed query should be quiet.
			expect(immediateRemovedQuery.getChunks().length).toBe(
				0,
				'[Immediate] immediateRemovedQuery should be quiet on the tick after reaction',
			)
			immediateTestPhase = 'IMMEDIATE_COMPLETE'
			break

		case 'IMMEDIATE_COMPLETE':
			immediateTestComplete = true
			ECS.destroyEntity(immediateTestEntityId)
			resolveImmediateTest()
			break
	}
}

ecs.registerTask({
	name: 'ReactivityTest Init',
	frequency: 'init',
	type: 'main_thread',
	function: initReactivityTest,
})

ecs.registerTask({
	name: 'ReactivityTest',
	frequency: 'logic',
	type: 'main_thread',
	function: updateReactivityTest,
})
