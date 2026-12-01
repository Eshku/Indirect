const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { churnTag, churnData, verification, position, velocity, rotation, componentA, componentB } =
	ecs.getComponentIDs()
const { dataIntegrity } = ecs.getKernelIDs()

import {
	compile,
	instantiate,
	getQuery,
	getEntities,
	getChunkSize,
	getComponentData,
	setComponent,
	destroyEntity,
	destroyEntitiesInChunk,
} from '@core/systemAPI.js'

/**
 * DataIntegrityTestSystem — a critical data integrity test designed to detect stale
 * data and memory corruption bugs within the ECS core, particularly those related to
 * chunk memory recycling.
 *
 * --- How It Works ---
 * 1.  **Churn Generation**: alternates between a "Creation" phase and a "Destruction"
 *     phase to create intense churn — rapid creation/destruction of entities — forcing
 *     the memory manager to recycle chunk slots frequently.
 * 2.  **Data Ownership Verification (The Core Test)**: the KERNEL runs in parallel on
 *     worker threads. It primes `churnData.entityId` with the entity's actual ID on
 *     first sight, then on subsequent frames compares the stored ID against the actual
 *     ID for that slot. A mismatch proves stale data from a recycled slot → the entity
 *     is marked with a failure status in its `verification` component.
 * 3.  **Reporting**: the PROCESS work task queries for failure-marked entities and logs
 *     a detailed `DATA CORRUPTION DETECTED!` error.
 */

const maxEntities = 2000
const creationBatchSize = 100
const destructionPercentage = 0.8 // Destroy 80% of entities each destruction phase

const creationPhaseDuration = 2.0 // seconds
const destructionPhaseDuration = 0.5 // seconds
let phaseTimer = creationPhaseDuration
let isCreationPhase = true

// --- Archetype Variant Setup for Resize Test ---
// This list of component combinations creates a variety of unique archetypes, forcing
// the SharedArchetypeHashMap to resize.
let archetypeVariantCounter = 0
const archetypeVariants = [
	{}, // Base archetype { churnTag, churnData, verification }
	{ position: {} }, // + position
	{ velocity: {} }, // + velocity
	{ rotation: {} }, // + rotation
	{ componentA: {} }, // + componentA
	{ componentB: {} }, // + componentB
	{ position: {}, velocity: {} }, // + position, velocity
	{ position: {}, rotation: {} }, // + position, rotation
]

let churnQuery = null
let query = null
let verificationUpdatePayload = null

ecs.registerTask({
	name: 'DataIntegrityTest Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		churnQuery = getQuery({ with: [churnTag] })
		query = getQuery({ with: [churnTag, churnData, verification] })

		verificationUpdatePayload = compile(
			{ verification: { status: 2 } }, // The data we want to set
		)

		console.log('[ChurnTest] System initialized. Starting in Creation phase.')
	},
})

// --- 1. CHURN (main-thread work): churn generation (create/destroy entities) ---
const CHURN_TASK = ecs.registerTask({
	name: 'DataIntegrityTest Churn',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ deltaTime, currentVersion }) => {
		// --- Update phase timer ---
		phaseTimer -= deltaTime
		if (phaseTimer <= 0) {
			isCreationPhase = !isCreationPhase
			phaseTimer = isCreationPhase ? creationPhaseDuration : destructionPhaseDuration
		}

		// --- Execute Current Phase Logic ---
		if (isCreationPhase) {
			// Create new entities if we are below the max count.
			const currentCount = churnQuery.count
			if (currentCount < maxEntities) {
				// This loop creates entities with different archetypes to trigger
				// the SharedArchetypeHashMap resize mechanism.
				for (let i = 0; i < creationBatchSize; i++) {
					const variantData = archetypeVariants[archetypeVariantCounter]
					const payload = compile({
						churnTag: {},
						churnData: { creationTick: currentVersion, entityId: 0n },
						verification: { status: 0 },
						...variantData,
					})
					instantiate(payload, 1)

					archetypeVariantCounter = (archetypeVariantCounter + 1) % archetypeVariants.length
				}
			}
		} else {
			// Destroy a large portion of existing entities.
			const entitiesToDestroy = []
			const churnChunkIds = churnQuery.getChunks()
			for (let i = 0; i < churnChunkIds.length; i++) {
				const chunkId = churnChunkIds[i]
				const entities = getEntities(chunkId)
				for (let j = 0; j < getChunkSize(chunkId); j++) {
					if (Math.random() < destructionPercentage) {
						entitiesToDestroy.push(entities[j])
					}
				}
			}

			for (const entityId of entitiesToDestroy) {
				destroyEntity(entityId)
			}
		}
	},
})

// --- Partitioner: emits one kernel job per relevant chunk each logic tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'DataIntegrityTest Partition',
	frequency: 'logic',
	type: 'partitioner',
	reads: [churnTag],
	function: writer => {
		writer.scheduleQuery(query, KERNEL_TASK)
	},
})

// --- 2. KERNEL (parallel): data ownership verification per chunk ---
const KERNEL_TASK = ecs.registerTask({
	name: 'DataIntegrityTest Kernel',
	frequency: 'logic',
	type: 'kernel',
	kernel: dataIntegrity,
	reads: [churnData, verification],
	writes: [churnData, verification],
	context: {
		churnData,
		verification,
	},
})

// --- 3. REPORT (main-thread work): reports any detected corruption ---
ecs.registerTask({
	name: 'DataIntegrityTest Report',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion }) => {
		// Only run the check periodically to avoid log spam.
		if (currentVersion % 60 !== 0) return

		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const verifications = getComponentData(chunkId, verification)
			const churnDataComponent = getComponentData(chunkId, churnData)
			const entities = getEntities(chunkId)
			//console.log(`Running integrity test chunk ${chunkId} with ${getChunkSize(chunkId)} entities.`)

			for (let j = 0; j < getChunkSize(chunkId); j++) {
				// Check for failure status (-1) that hasn't been logged yet.

				if (verifications.status[j] === -1) {
					const entityId = entities[j]
					const storedEntityId = churnDataComponent.entityId[j]
					const storedTick = churnDataComponent.creationTick[j]

					console.error(`[ChurnTest] DATA CORRUPTION DETECTED!`, {
						entityId: entityId.toString(),
						location: ecs.entityManager.getEntityLocation(entityId),
						message: 'Component data does not belong to this entity. Stale data from a recycled chunk slot.',
						actualEntityId: entityId.toString(),
						storedEntityId: storedEntityId.toString(),
						storedCreationTick: storedTick,
					})

					// Mark as logged to prevent spamming the console every frame for the same error.
					setComponent(entityId, verificationUpdatePayload)
				}
			}
		}
	},
	// reads verification + churnData -> resolver orders it AFTER the kernel (RAW).
	reads: [verification, churnData],
})
