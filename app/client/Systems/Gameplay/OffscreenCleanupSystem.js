const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')


const { enemyTag, playerTag, position, lifecycleState, threatCost, spawnDirector, visibility, tint } =
	ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

// Define a large distance outside of which enemies will be culled.
// This should be significantly larger than the screen + spawn radius.
const CULLING_DISTANCE = 4000
const CULLING_DISTANCE_SQ = CULLING_DISTANCE * CULLING_DISTANCE

/**
 * A system that runs periodically to clean up enemies that are very far
 * from the player. This prevents an infinite accumulation of off-screen
 * entities, saving resources. Culled enemies have their threat cost
 * refunded to the SpawnDirector.
 */

const enemyQuery = ecs.getQuery({
	with: [enemyTag, position, threatCost, lifecycleState, visibility, tint],
})

const playerQuery = ecs.getQuery({ with: [playerTag, position] })
const directorQuery = ecs.getQuery({ with: [spawnDirector] })

let isActiveMaskId = ecs.getMaskId('isActive')
let isDeadMaskId = ecs.getMaskId('isDead')
let scratchBuffer = ecs.createScratchBuffer()

let playerId = 0n
let directorId = 0n

ecs.registerTask({
	name: 'OffscreenCleanup Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		playerId = playerQuery.getSingleEntity()
		directorId = directorQuery.getSingleEntity()
	},
})

ecs.registerTask({
	name: 'OffscreenCleanup',
	frequency: 1,
	type: 'main_thread',
	reads: [position, threatCost, spawnDirector],
	writes: [lifecycleState, spawnDirector, visibility, tint],
	function: () => {
		let playerX = 0
		let playerY = 0
		const playerChunkIds = playerQuery.getChunks()
		if (playerChunkIds.length > 0) {
			const playerChunkId = playerChunkIds[0]
			if (ecs.getChunkSize(playerChunkId) > 0) {
				const playerPositions = ecs.getComponentData(playerChunkId, position)
				playerX = playerPositions.x[0]
				playerY = playerPositions.y[0]
			}
		}

		let totalRefund = 0

		const enemyChunkIds = enemyQuery.getChunks()
		for (let i = 0; i < enemyChunkIds.length; i++) {
			const chunkId = enemyChunkIds[i]
			const positions = ecs.getComponentData(chunkId, position)
			const costs = ecs.getComponentData(chunkId, threatCost)
			const states = ecs.getComponentData(chunkId, lifecycleState)
			const visibilities = ecs.getComponentData(chunkId, visibility)
			const tints = ecs.getComponentData(chunkId, tint)
			let wasChunkModified = false

			const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const dx = positions.x[indexInChunk] - playerX
				const dy = positions.y[indexInChunk] - playerY
				const distSq = dx * dx + dy * dy

				if (distSq > CULLING_DISTANCE_SQ) {
					totalRefund += costs.value[indexInChunk]
					// Instantly mark for pooling, make invisible, and reset tint.
					ecs.clearBit(isActiveMaskId, chunkId, indexInChunk)
					ecs.setBit(isDeadMaskId, chunkId, indexInChunk)
					states.state[indexInChunk] = LIFECYCLE.DEAD
					visibilities.isVisible[indexInChunk] = 0
					tints.r[indexInChunk] = 1.0
					tints.g[indexInChunk] = 1.0
					tints.b[indexInChunk] = 1.0
					tints.a[indexInChunk] = 1.0
					// Mark the specific entity as dirty for narrow-phase checks.
					ecs.markEntityDirty(chunkId, indexInChunk, lifecycleState)
					ecs.markEntityDirty(chunkId, indexInChunk, visibility)
					ecs.markEntityDirty(chunkId, indexInChunk, tint)
					wasChunkModified = true
				}
			}
			// If any entity in this chunk had its lifecycle state changed, we must perform a
			// broad-phase dirty mark so that reactive systems like PoolingSystem will process this chunk.
			if (wasChunkModified) {
				ecs.markComponentDirty(chunkId, lifecycleState)
				ecs.markComponentDirty(chunkId, visibility)
				ecs.markComponentDirty(chunkId, tint)
			}
		}

		if (totalRefund > 0) {
			// The director is a singleton, so this loop will run once.
			const directorChunkIds = directorQuery.getChunks()
			for (let i = 0; i < directorChunkIds.length; i++) {
				const director = ecs.getComponentData(directorChunkIds[i], spawnDirector)
				director.threatBudget[0] = director.threatBudget[0] + totalRefund
			}
		}
	},
})

