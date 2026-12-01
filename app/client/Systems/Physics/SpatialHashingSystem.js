const { engine } = await import(`@client/Engine.js`)

const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	getChunkSize,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
} from '@core/systemAPI.js'

const { SpatialHashGrid, SPATIAL_GRID_CONFIG } = await import(`@core/DataStructures/SpatialHashGrid.js`)

const {
	aabb,
	position,
	rotation,
	circleCollider,
	boxCollider,
	orientedBoxCollider,
	collisionLayer,
	lifecycleState,
	playerTag,
} = ecs.getComponentIDs()

/**
 * Manages the spatial hash grid on the main thread.
 * Clears, repositions (based on player position), and populates the grid with all
 * relevant entities each frame. Also calculates and caches each entity's AABB into
 * the `AABB` component for other systems to use. Prepares the grid for safe,
 * parallel read-only queries by worker threads.
 */

const positionId = position
const rotationId = rotation
const circleColliderId = circleCollider
const boxColliderId = boxCollider
const orientedBoxColliderId = orientedBoxCollider
const collisionLayerId = collisionLayer
const aabbId = aabb
const lifecycleStateId = lifecycleState

const playerQuery = getQuery({
	with: [playerTag, position],
})


const collidablesQuery = getQuery({
	with: [position, collisionLayer, aabb, lifecycleState],
	any: [circleCollider, boxCollider, orientedBoxCollider],
})

let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

let lastPlayerX = 0
let lastPlayerY = 0

// Initialize the shared main-thread grid at module load (managers are ready by then).
let grid = engine.getSpatialHashGrid()

ecs.registerTask({
	name: 'SpatialHashing',
	frequency: 'logic',
	type: 'main_thread',
	reads: [position, rotation, circleCollider, boxCollider, orientedBoxCollider, collisionLayer],
	writes: [aabb],
	function: () => {
		// --- 1. Clear and Reposition Phase ---
		const playerChunkIds = playerQuery.getChunks()
		for (let i = 0; i < playerChunkIds.length; i++) {
			const chunkId = playerChunkIds[i]
			if (getChunkSize(chunkId) > 0) {
				const pos = getComponentData(chunkId, positionId)
				lastPlayerX = pos.x[0]
				lastPlayerY = pos.y[0]
				break
			}
		}

		// Use the last known player position for the grid.
		const playerX = lastPlayerX
		const playerY = lastPlayerY

		grid.clearAndReposition(playerX, playerY)

		// --- 2. Populate Phase ---
		const collidableChunkIds = collidablesQuery.getChunks()
		for (let i = 0; i < collidableChunkIds.length; i++) {
			const chunkId = collidableChunkIds[i]
			const positions = getComponentData(chunkId, positionId)
			const entities = getEntities(chunkId)

			const circleColliders = getComponentData(chunkId, circleColliderId)
			const boxColliders = getComponentData(chunkId, boxColliderId)
			const orientedBoxColliders = getComponentData(chunkId, orientedBoxColliderId)
			const rotations = getComponentData(chunkId, rotationId)

			const aabbs = getComponentData(chunkId, aabbId)

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const x = positions.x[indexInChunk]
				const y = positions.y[indexInChunk]

				let minX = Infinity,
					minY = Infinity,
					maxX = -Infinity,
					maxY = -Infinity
				let hasCollider = false

				if (circleColliders) {
					const radius = circleColliders.radius[indexInChunk]
					minX = Math.min(minX, x - radius)
					minY = Math.min(minY, y - radius)
					maxX = Math.max(maxX, x + radius)
					maxY = Math.max(maxY, y + radius)
					hasCollider = true
				}

				if (boxColliders) {
					const halfWidth = boxColliders.width[indexInChunk] / 2
					const halfHeight = boxColliders.height[indexInChunk] / 2
					minX = Math.min(minX, x - halfWidth)
					minY = Math.min(minY, y - halfHeight)
					maxX = Math.max(maxX, x + halfWidth)
					maxY = Math.max(maxY, y + halfHeight)
					hasCollider = true
				}

				if (orientedBoxColliders) {
					const angle = rotations.angle[indexInChunk]
					const halfWidth = orientedBoxColliders.width[indexInChunk] / 2
					const halfHeight = orientedBoxColliders.height[indexInChunk] / 2

					const c = Math.abs(Math.cos(angle))
					const s = Math.abs(Math.sin(angle))
					const worldHalfWidth = halfWidth * c + halfHeight * s
					const worldHalfHeight = halfWidth * s + halfHeight * c

					minX = Math.min(minX, x - worldHalfWidth)
					minY = Math.min(minY, y - worldHalfHeight)
					maxX = Math.max(maxX, x + worldHalfWidth)
					maxY = Math.max(maxY, y + worldHalfHeight)
					hasCollider = true
				}

				if (hasCollider) {
					aabbs.minX[indexInChunk] = minX
					aabbs.minY[indexInChunk] = minY
					aabbs.maxX[indexInChunk] = maxX
					aabbs.maxY[indexInChunk] = maxY

					grid.add(entities[indexInChunk], chunkId, indexInChunk, minX, minY, maxX, maxY)
				}
			}
		}
	},
})
