const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery, getComponentData, getMaskId, createScratchBuffer, getIndicesFromMask } from '@core/systemAPI.js'

const { rotation, spinning } = ecs.getComponentIDs()

/**
 * Applies a constant rotation to entities that have the `Spinning` component.
 */

const query = getQuery({
	with: [rotation, spinning],
})

let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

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
			const rotationArrays = getComponentData(chunkId, rotation)
			const spinningArrays = getComponentData(chunkId, spinning)

			const angle = rotationArrays.angle
			const rate = spinningArrays.rate

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				angle[indexInChunk] += rate[indexInChunk] * deltaTime
			}
		}
	},
})
