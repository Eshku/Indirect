const ecs = await import('@core/ecs.js')

const { position, velocity } = ecs.getComponentIDs()
const { lifecycleState } = ecs.getComponentIDs()

/**
 * A final-pass physics task that integrates velocity into position. Runs after all
 * systems that modify velocity (Movement, EnemyAI, ...) but before collision, so the
 * final position reflects the fully-calculated velocity for the frame.
 */

const query = ecs.getQuery({
	with: [position, velocity, lifecycleState],
})

let isActiveMaskId = ecs.getMaskId('isActive')
let scratchBuffer = ecs.createScratchBuffer()

ecs.registerTask({
	name: 'ApplyVelocity',
	frequency: 'logic',
	type: 'main_thread',
	reads: [velocity],
	writes: [position],
	function: ({ deltaTime }) => {
		// High-volatility: assumes most entities are moving. No reactive query, no
		// dirty marking. SyncTransforms (visuals) also non-reactive.
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const posArrays = ecs.getComponentData(chunkId, position)
			const velArrays = ecs.getComponentData(chunkId, velocity)

			const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				posArrays.x[indexInChunk] += velArrays.x[indexInChunk] * deltaTime
				posArrays.y[indexInChunk] += velArrays.y[indexInChunk] * deltaTime
			}
		}
	},
})
