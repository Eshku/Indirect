const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	clearBit,
	setBit,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { playerProjectile, velocity, range, distanceTraveled, lifecycleState, visibility, tint } = ecs.getComponentIDs()
const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * Manages the lifecycle of projectiles with a limited range: updates their distance
 * traveled and marks them DEAD when they exceed their range (projectiles pool
 * instantly, no death animation).
 */

const query = getQuery({
	with: [playerProjectile, velocity, range, distanceTraveled, lifecycleState, visibility, tint],
})

let isActiveMaskId = getMaskId('isActive')
let isDeadMaskId = getMaskId('isDead')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'ProjectileLifetime',
	frequency: 'logic',
	type: 'main_thread',
	reads: [velocity, range],
	writes: [distanceTraveled, lifecycleState, visibility, tint],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()

		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const velocities = getComponentData(chunkId, velocity)
			const ranges = getComponentData(chunkId, range)
			const distances = getComponentData(chunkId, distanceTraveled)
			const states = getComponentData(chunkId, lifecycleState)
			const visibilities = getComponentData(chunkId, visibility)
			const tints = getComponentData(chunkId, tint)
			let wasChunkModified = false

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const speed = Math.sqrt(velocities.x[indexInChunk] ** 2 + velocities.y[indexInChunk] ** 2)
				distances.value[indexInChunk] += speed * deltaTime

				if (distances.value[indexInChunk] >= ranges.value[indexInChunk]) {
					// Projectiles are instantly pooled, they do not have a death animation.
					// We transition them from ACTIVE to DEAD for the PoolingSystem to handle.
					clearBit(isActiveMaskId, chunkId, indexInChunk)
					setBit(isDeadMaskId, chunkId, indexInChunk)
					states.state[indexInChunk] = LIFECYCLE.DEAD

					// Also make them invisible and reset their tint immediately.
					visibilities.isVisible[indexInChunk] = 0
					tints.r[indexInChunk] = 1.0
					tints.g[indexInChunk] = 1.0
					tints.b[indexInChunk] = 1.0
					tints.a[indexInChunk] = 1.0

					markEntityDirty(chunkId, indexInChunk, lifecycleState)
					markEntityDirty(chunkId, indexInChunk, visibility)
					markEntityDirty(chunkId, indexInChunk, tint)
					wasChunkModified = true
				}
			}

			if (wasChunkModified) {
				markComponentDirty(chunkId, lifecycleState)
				markComponentDirty(chunkId, visibility)
				markComponentDirty(chunkId, tint)
			}
		}
	},
})
