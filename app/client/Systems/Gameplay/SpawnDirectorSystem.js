const { engine } = await import(`@client/Engine.js`)
const { ecs, entityManager, gameManager, physicsManager, prefabManager } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	getChunkSize,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	isBitSet,
	clearBit,
	setBit,
	enableComponentById,
	disableComponentById,
	isComponentEnabled,
	enableComponent,
	disableComponent,
	markEntityDirty,
	markEntitiesDirtyById,
	markComponentDirty,
	compile,
	instantiate,
	getEntityLocation,
} from '@core/systemAPI.js'

const {
	spawnDirector,
	playerTag,
	position,
	lifecycleState,
	health,
	velocity,
	movementIntent,
	threatCost,
	tint,
	hitFlash,
	damageCollisionBuffer,
	hitHistory,
	distanceTraveled,
	aiParameters,
	visibility,
	scale,
	spinningDroneTag,
	explosiveDroneTag,
} = ecs.getComponentIDs()

// A fixed radius around the player considered the "safe zone". Enemies will spawn outside this radius.
const SAFE_SPAWN_RADIUS = 2000

// The maximum number of entities allowed in a potential spawn area.
// A small threshold makes finding a spawn location more robust without creating dense clumps.
const MAX_ALLOWED_SPAWN_OVERLAP = 3

const SPAWN_ANIMATION_DURATION = 1
const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

const MAX_SPAWN_ATTEMPTS = 5
const WAVE_CLUSTER_RADIUS = 200 // The radius of the area we need to be somewhat empty.

const MAX_SPAWN_QUERY_RESULTS = 256
const SPAWN_QUEUE_CAPACITY = 2048

/**
 * The DirectorSystem is responsible for procedurally spawning enemies.
 * It runs on a timer and, when triggered, spawns a cluster of enemies
 * at a location outside the player's current view.
 */


// -- timing / config --
let time = 0
let maxSpawnsPerFrame = 100

// -- wave budgeting --
let waveChoiceResult = { chosenEnemies: [], spentBudget: 0 }
let affordableEnemiesCache = []
let spawnableEnemies = []
let minSpawnCost = Infinity


let directorQuery = null
let playerQuery = null
let playerId = 0n

// -- masks / flags --
let isSpawningMaskId = 0
let isPooledMaskId = 0

// -- resettable component sets --
let payloadResettableComponentIds = new Set()
let resettableComponentIds = new Set()

// -- spatial query --
let grid = null
let spawnQueryResult = null

// -- batching --
let spawnQueue = null
let spawnIndexCounter = 0
let spawnLocation = { x: 0, y: 0 }
let newCreationsBatch = null

// -- reactive tracking --
let modifiedChunksForReactiveSystems = new Set()
let modifiedComponentIdsForReset = new Set()

ecs.registerTask({
	name: 'SpawnDirector Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		_initPropertiesAndQueries()
		_defineResettableComponents()
		_initSpawnableEnemies()
		_initSpawnLocationLogic()
		_initBatchingStructures()
	},
})

ecs.registerTask({
	name: 'SpawnDirector',
	frequency: 'logic',
	type: 'main_thread',
	reads: [],
	writes: [spawnDirector],
	function: ({ deltaTime }) => {
		time += deltaTime

		// This system only acts if a SpawnDirector entity exists.
		const directorChunkIds = directorQuery.getChunks()
		for (let i = 0; i < directorChunkIds.length; i++) {
			const chunkId = directorChunkIds[i]
			const directorState = getComponentData(chunkId, spawnDirector)

			const currentBudget = directorState.threatBudget[0]
			let growthRate = directorState.threatGrowthRate[0]
			const maxBudget = directorState.maxThreatBudget[0]
			const minSpawnBudget = directorState.minSpawnBudget[0]
			const escalationRate = directorState.threatGrowthEscalationRate[0]

			// Escalate the growth rate and accrue threat budget based on the elapsed time.
			growthRate += escalationRate * deltaTime
			directorState.threatGrowthRate[0] = growthRate
			directorState.threatBudget[0] = Math.min(maxBudget, currentBudget + growthRate * deltaTime)

			// Check if we have enough budget to trigger a spawn wave.
			if (directorState.threatBudget[0] >= minSpawnCost && directorState.threatBudget[0] >= minSpawnBudget) {
				// Spend the budget and spawn the wave.
				const spentBudget = spawnWave(directorState.threatBudget[0])

				// Deduct the budget that was actually spent.
				directorState.threatBudget[0] -= spentBudget
			}
		}

		// Process a batch of spawn requests from the queue each frame.
		_processSpawnQueue()
	},
})

function spawnWave(budget) {
	_chooseEnemiesForWave(budget, waveChoiceResult)
	const { chosenEnemies, spentBudget } = waveChoiceResult
	if (chosenEnemies.length === 0) {
		return 0 // Nothing was spawned, so no budget was spent.
	}

	const foundLocation = _findEmptySpawnLocation(spawnLocation)
	if (!foundLocation) {
		//console.warn('DirectorSystem: Could not find an empty spot to spawn wave. Skipping wave, budget not spent.')
		return 0 // Could not spawn, so no budget was spent.
	}

	// If the queue was empty, we are starting a new cluster, so reset the index.
	if (spawnQueue.count === 0) {
		spawnIndexCounter = 0
	}

	// Enqueue the spawn requests into our SoA queue to be throttled.
	const queue = spawnQueue
	for (const enemyInfo of chosenEnemies) {
		if (queue.count >= queue.capacity) break // Queue is full
		queue.enemyInfoIndex[queue.count] = enemyInfo.index
		queue.x[queue.count] = spawnLocation.x
		queue.y[queue.count] = spawnLocation.y
		queue.count++
	}

	return spentBudget
}

function _findEmptySpawnLocation(outLocation) {
	let playerX = 0
	let playerY = 0
	const playerChunkIds = playerQuery.getChunks()
	const playerChunkId = playerChunkIds[0]
	const playerPositions = getComponentData(playerChunkId, position)
	playerX = playerPositions.x[0]
	playerY = playerPositions.y[0]

	const searchRadius = SAFE_SPAWN_RADIUS + WAVE_CLUSTER_RADIUS

	// Attempt to find an empty spot by picking a random angle.
	for (let attempt = 0; attempt < MAX_SPAWN_ATTEMPTS; attempt++) {
		// Pick a random angle.
		const randomAngle = Math.random() * 2 * Math.PI

		const x = playerX + searchRadius * Math.cos(randomAngle)
		const y = playerY + searchRadius * Math.sin(randomAngle)

		grid.queryRadius(x, y, WAVE_CLUSTER_RADIUS, spawnQueryResult)

		if (spawnQueryResult.count <= MAX_ALLOWED_SPAWN_OVERLAP) {
			outLocation.x = x
			outLocation.y = y
			return true // Success!
		}
	}

	return false // Failed to find a spot.
}

function _gatherPooledEnemiesByType() {
	for (const enemyInfo of spawnableEnemies) {
		enemyInfo.pool.length = 0 // Clear the pool from the previous frame.
		const pooledChunkIds = enemyInfo.pooledQuery.getChunks()
		for (const chunkId of pooledChunkIds) {
			const entities = getEntities(chunkId)
			// Use the mask to efficiently find all pooled entities of this type.
			const pooledCount = getIndicesFromMask(isPooledMaskId, chunkId, spawnQueryResult.entityIndices) // Re-use a scratch buffer
			for (let j = 0; j < pooledCount; j++) {
				const indexInChunk = spawnQueryResult.entityIndices[j]
				enemyInfo.pool.push(entities[indexInChunk])
			}
		}
	}
}

function _processSpawnQueue() {
	modifiedChunksForReactiveSystems.clear()
	const processCount = Math.min(spawnQueue.count, maxSpawnsPerFrame)
	if (processCount === 0) {
		return
	}

	// --- Batch Processing Setup ---
	_gatherPooledEnemiesByType()
	const separation = 48
	const phi = (1 + Math.sqrt(5)) / 2

	// Clear per-frame buffers.
	for (const batch of newCreationsBatch.batches) {
		batch.count = 0
	}

	// 1. Group spawn requests into reuses and new creations.
	for (let i = 0; i < processCount; i++) {
		// Process from the end of the queue and decrement count to "pop" them.
		const reqIndex = --spawnQueue.count
		const enemyInfo = spawnableEnemies[spawnQueue.enemyInfoIndex[reqIndex]]
		const locationX = spawnQueue.x[reqIndex]
		const locationY = spawnQueue.y[reqIndex]
		const index = spawnIndexCounter++

		// Prioritize reusing an entity from the specific pool for this enemy type.
		if (enemyInfo.pool.length > 0) {
			const entityToReuseId = enemyInfo.pool.pop()
			_resetReusedEnemy(entityToReuseId, enemyInfo, locationX, locationY, index, separation, phi)
		} else {
			const batch = newCreationsBatch.batches[enemyInfo.index]
			const newIndex = batch.count
			batch.x[newIndex] = locationX
			batch.y[newIndex] = locationY
			batch.spawnIndex[newIndex] = index
			batch.count++
		}
	}

	// 3. Process new creations in batches.
	for (let i = 0; i < newCreationsBatch.batches.length; i++) {
		const batch = newCreationsBatch.batches[i]
		if (batch.count > 0) {
			const enemyInfo = spawnableEnemies[i]
			_createNewEnemiesInBatch(enemyInfo, batch, separation, phi)
		}
	}

	// After processing, mark the chunks containing reused entities as dirty for reactive systems.
	for (const chunkId of modifiedChunksForReactiveSystems) {
		for (const typeId of resettableComponentIds) {
			markComponentDirty(chunkId, typeId)
		}
	}
}

function _createNewEnemiesInBatch(enemyInfo, requests, separation, phi) {
	const count = requests.count
	if (count === 0) return

	// Get the pre-compiled payload.
	const payload = enemyInfo.creationPayload

	// Fill the payload's buffers with unique data for each entity.
	for (let i = 0; i < count; i++) {
		const locationX = requests.x[i]
		const locationY = requests.y[i]
		const index = requests.spawnIndex[i]
		const radius = Math.sqrt(index + 0.5) * separation
		const angle = 2 * Math.PI * index * phi

		payload.buffers.position.x[i] = locationX + radius * Math.cos(angle)
		payload.buffers.position.y[i] = locationY + radius * Math.sin(angle)
		payload.buffers.threatCost.value[i] = enemyInfo.cost
		payload.buffers.aiParameters.randomSeed[i] = Math.random()
	}

	// Issue a single, highly efficient command to create `count` entities.
	// The payload has a larger capacity, but we only use the first `count` slots.
	instantiate(payload, count)
}

function _resetReusedEnemy(entityId, enemyInfo, locationX, locationY, index, separation, phi) {
	const location = getEntityLocation(entityId) // pooled entities are not destroyed.

	const { chunkId, indexInChunk } = location
	modifiedComponentIdsForReset.clear()
	const modifiedComponentIds = modifiedComponentIdsForReset

	// --- 1. Apply static resets from the pre-compiled payload ---
	// This handles resetting components like velocity, tint, scale, etc., to their default or spawn-specific states.
	if (enemyInfo.resetPayload) {
		for (const item of enemyInfo.resetPayload.layout) {
			const { typeId, componentName, propKey } = item
			const targetArray = getComponentData(chunkId, typeId)[propKey]
			const sourceValue = enemyInfo.resetPayload.buffers[componentName][propKey][0]
			targetArray[indexInChunk] = sourceValue
			modifiedComponentIds.add(typeId)
		}
	}

	// --- 2. Handle special cases and dynamically calculated data ---
	// Position: Calculate a new position within the spawn cluster.
	const positions = getComponentData(chunkId, position)
	const radius = Math.sqrt(index + 0.5) * separation
	const angle = 2 * Math.PI * index * phi
	positions.x[indexInChunk] = locationX + radius * Math.cos(angle)
	positions.y[indexInChunk] = locationY + radius * Math.sin(angle)
	modifiedComponentIds.add(position)

	// ThreatCost: Set the cost for this specific enemy instance.
	const costs = getComponentData(chunkId, threatCost)
	costs.value[indexInChunk] = enemyInfo.cost
	modifiedComponentIds.add(threatCost)

	// AI Parameters: Provide a new random seed for varied behavior.
	const aiParams = getComponentData(chunkId, aiParameters)
	aiParams.randomSeed[indexInChunk] = Math.random()
	modifiedComponentIds.add(aiParameters)

	// --- 3. Handle enable/disable state for components ---
	// If the entity has a hitFlash component, ensure it's disabled upon reuse.
	const hitFlashes = getComponentData(chunkId, hitFlash) // May be undefined
	if (hitFlashes && isComponentEnabled(chunkId, indexInChunk, hitFlash)) {
		disableComponent(chunkId, indexInChunk, hitFlash)
	}

	// --- 4. Update lifecycle state masks for queries ---
	clearBit(isPooledMaskId, chunkId, indexInChunk)
	setBit(isSpawningMaskId, chunkId, indexInChunk)

	// --- 5. Mark all modified components as dirty for same-frame reactivity ---
	markEntitiesDirtyById(entityId, Array.from(modifiedComponentIds))
	modifiedChunksForReactiveSystems.add(chunkId)
}

function _chooseEnemiesForWave(initialBudget, outResult) {
	outResult.chosenEnemies.length = 0
	const chosenEnemies = outResult.chosenEnemies
	let remainingBudget = initialBudget

	const minCost = minSpawnCost

	// Ensure we can afford at least the cheapest enemy.
	while (remainingBudget >= minCost) {
		// 1. Get a list of affordable enemies and their total weight without allocating new arrays.
		affordableEnemiesCache.length = 0
		let totalWeight = 0
		for (const enemy of spawnableEnemies) {
			if (enemy.cost <= remainingBudget) {
				affordableEnemiesCache.push(enemy)
				totalWeight += enemy.weight
			}
		}

		if (affordableEnemiesCache.length === 0) break

		// 3. Pick one enemy from the affordable list using weighted random selection.
		const randomWeight = Math.random() * totalWeight
		let weightSum = 0,
			chosenEnemy = null
		for (const enemy of affordableEnemiesCache) {
			weightSum += enemy.weight
			if (randomWeight <= weightSum) {
				chosenEnemy = enemy
				break
			}
		}

		if (chosenEnemy) {
			chosenEnemies.push(chosenEnemy)
			remainingBudget -= chosenEnemy.cost
		} else {
			// This case should not be reached if affordableEnemies is not empty, but acts as a safeguard.
			break
		}
	}

	outResult.spentBudget = initialBudget - remainingBudget
}

function _initPropertiesAndQueries() {
	time = 0
	maxSpawnsPerFrame = 100
	waveChoiceResult = { chosenEnemies: [], spentBudget: 0 }
	affordableEnemiesCache = []

	directorQuery = getQuery({ with: [spawnDirector] })
	playerQuery = getQuery({ with: [playerTag, position] })
	playerId = playerQuery.getSingleEntity()

	isSpawningMaskId = getMaskId('isSpawning')
	isPooledMaskId = getMaskId('isPooled')
}

function _defineResettableComponents() {
	// Define which components are reset via the payload.
	payloadResettableComponentIds = new Set([
		lifecycleState,
		health,
		velocity,
		movementIntent,
		hitFlash,
		tint,
		damageCollisionBuffer,
		hitHistory,
		distanceTraveled,
		scale,
		visibility,
	])

	// Define which components are reset manually (e.g., require calculation).
	const manualResettableComponentIds = new Set([position, threatCost, aiParameters])

	// Combine them for the final dirty marking.
	resettableComponentIds = new Set([...payloadResettableComponentIds, ...manualResettableComponentIds])
}

function _initSpawnableEnemies() {
	spawnableEnemies = [
		{ prefabName: 'spinningDrone', cost: 5, weight: 10, tagId: spinningDroneTag },
		{ prefabName: 'explosiveDrone', cost: 15, weight: 2, tagId: explosiveDroneTag },
	]

	spawnableEnemies.forEach((enemy, index) => {
		enemy.index = index
		_compilePayloadsForEnemy(enemy)
	})

	minSpawnCost =
		spawnableEnemies.length > 0 ? spawnableEnemies.reduce((min, e) => Math.min(min, e.cost), Infinity) : Infinity
}

function _compilePayloadsForEnemy(enemy) {
	// Create a dedicated query and pool for each enemy type.
	enemy.pooledQuery = getQuery({
		with: [enemy.tagId, lifecycleState],
	})
	enemy.pool = []

	// Compile a "reset payload" for reusing entities from the pool.
	const resetPayloadSource = prefabManager.getPrefabDefaultsForComponents(
		enemy.prefabName,
		payloadResettableComponentIds,
	)
	enemy.resetPayload = compile(resetPayloadSource, {
		count: 1,
		overrides: {
			lifecycleState: {
				state: LIFECYCLE.SPAWNING,
				timer: SPAWN_ANIMATION_DURATION,
				duration: SPAWN_ANIMATION_DURATION,
			},
			visibility: { isVisible: 1 },
			scale: { x: 0.01, y: 0.01 },
			velocity: { x: 0, y: 0 },
			tint: { r: 1, g: 1, b: 1, a: 0 },
		},
	})

	// Pre-compile a max-capacity payload for creating NEW enemies.
	if (enemy.tagId) {
		enemy.creationPayload = compile(enemy.prefabName, {
			count: maxSpawnsPerFrame,
			overrides: {
				position: {},
				threatCost: {},
				aiParameters: {},
				lifecycleState: {
					state: LIFECYCLE.SPAWNING,
					timer: SPAWN_ANIMATION_DURATION,
					duration: SPAWN_ANIMATION_DURATION,
				},
				visibility: { isVisible: 1 },
				scale: { x: 0.01, y: 0.01 },
				tint: { a: 0 },
			},
		})
	}
}

function _initSpawnLocationLogic() {
	grid = engine.getSpatialHashGrid()
	spawnQueryResult = {
		count: 0,
		capacity: MAX_SPAWN_QUERY_RESULTS,
		entityIds: new BigUint64Array(MAX_SPAWN_QUERY_RESULTS),
		chunkIds: new Uint16Array(MAX_SPAWN_QUERY_RESULTS),
		entityIndices: new Uint16Array(MAX_SPAWN_QUERY_RESULTS),
	}
}

function _initBatchingStructures() {
	spawnQueue = {
		enemyInfoIndex: new Uint16Array(SPAWN_QUEUE_CAPACITY),
		x: new Float64Array(SPAWN_QUEUE_CAPACITY),
		y: new Float64Array(SPAWN_QUEUE_CAPACITY),
		count: 0,
		capacity: SPAWN_QUEUE_CAPACITY,
	}
	spawnIndexCounter = 0
	spawnLocation = { x: 0, y: 0 }

	newCreationsBatch = {
		batches: Array.from({ length: spawnableEnemies.length }, () => ({
			x: new Float64Array(maxSpawnsPerFrame),
			y: new Float64Array(maxSpawnsPerFrame),
			spawnIndex: new Uint32Array(maxSpawnsPerFrame),
			count: 0,
		})),
	}

	modifiedChunksForReactiveSystems = new Set()
	modifiedComponentIdsForReset = new Set()
}
