const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')


const { playerProjectile, velocity, range, distanceTraveled, lifecycleState, visibility, tint } = ecs.getComponentIDs()
const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * Manages the lifecycle of projectiles with a limited range: updates their distance
 * traveled and marks them DEAD when they exceed their range (projectiles pool
 * instantly, no death animation).
 */

const query = ecs.getQuery({
	with: [playerProjectile, velocity, range, distanceTraveled, lifecycleState, visibility, tint],
})

let isActiveMaskId = ecs.getMaskId('isActive')
let isDeadMaskId = ecs.getMaskId('isDead')
let scratchBuffer = ecs.createScratchBuffer()

ecs.registerTask({
	name: 'ProjLifetime',
	frequency: 'logic',
	type: 'main_thread',
	reads: [velocity, range],
	writes: [distanceTraveled, lifecycleState, visibility, tint],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()

		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const velocities = ecs.getComponentData(chunkId, velocity)
			const ranges = ecs.getComponentData(chunkId, range)
			const distances = ecs.getComponentData(chunkId, distanceTraveled)
			const states = ecs.getComponentData(chunkId, lifecycleState)
			const visibilities = ecs.getComponentData(chunkId, visibility)
			const tints = ecs.getComponentData(chunkId, tint)
			let wasChunkModified = false

			const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const speed = Math.sqrt(velocities.x[indexInChunk] ** 2 + velocities.y[indexInChunk] ** 2)
				distances.value[indexInChunk] += speed * deltaTime

				if (distances.value[indexInChunk] >= ranges.value[indexInChunk]) {
					// Projectiles are instantly pooled, they do not have a death animation.
					// We transition them from ACTIVE to DEAD for the PoolingSystem to handle.
					ecs.clearBit(isActiveMaskId, chunkId, indexInChunk)
					ecs.setBit(isDeadMaskId, chunkId, indexInChunk)
					states.state[indexInChunk] = LIFECYCLE.DEAD

					// Also make them invisible and reset their tint immediately.
					visibilities.isVisible[indexInChunk] = 0
					tints.r[indexInChunk] = 1.0
					tints.g[indexInChunk] = 1.0
					tints.b[indexInChunk] = 1.0
					tints.a[indexInChunk] = 1.0

					ecs.markEntityDirty(chunkId, indexInChunk, lifecycleState)
					ecs.markEntityDirty(chunkId, indexInChunk, visibility)
					ecs.markEntityDirty(chunkId, indexInChunk, tint)
					wasChunkModified = true
				}
			}

			if (wasChunkModified) {
				ecs.markComponentDirty(chunkId, lifecycleState)
				ecs.markComponentDirty(chunkId, visibility)
				ecs.markComponentDirty(chunkId, tint)
			}
		}
	},
})

