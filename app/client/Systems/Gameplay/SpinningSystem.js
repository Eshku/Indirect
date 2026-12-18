const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')


const { rotation, spinning } = ecs.getComponentIDs()

/**
 * Applies a constant rotation to entities that have the `Spinning` component.
 */

const query = ecs.getQuery({
	with: [rotation, spinning],
})

let isActiveMaskId = ecs.getMaskId('isActive')
let scratchBuffer = ecs.createScratchBuffer()

ecs.registerTask({
	name: 'Spinning',
	frequency: 'logic',
	type: 'main_thread',
	reads: [spinning],
	writes: [rotation],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const rotationArrays = ecs.getComponentData(chunkId, rotation)
			const spinningArrays = ecs.getComponentData(chunkId, spinning)

			const angle = rotationArrays.angle
			const rate = spinningArrays.rate

			const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				angle[indexInChunk] += rate[indexInChunk] * deltaTime
			}
		}
	},
})

