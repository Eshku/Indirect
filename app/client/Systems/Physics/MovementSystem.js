const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery, getComponentData, getMaskId, createScratchBuffer, getIndicesFromMask } from '@core/systemAPI.js'

const { velocity, speed, movementIntent } = ecs.getComponentIDs()

/**
 * Translates each entity's desired normalized direction vector (`MovementIntent`)
 * into a velocity, which `ApplyVelocity` then integrates into position.
 */

const query = getQuery({
	with: [velocity, speed, movementIntent],
})

let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'Movement',
	frequency: 'logic',
	type: 'main_thread',
	reads: [movementIntent, speed],
	writes: [velocity],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const velocityArrays = getComponentData(chunkId, velocity)
			const intentArrays = getComponentData(chunkId, movementIntent)
			const speedArrays = getComponentData(chunkId, speed)

			const velX = velocityArrays.x
			const velY = velocityArrays.y
			const intentX = intentArrays.desiredX
			const intentY = intentArrays.desiredY
			const speedVal = speedArrays.value

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				velX[indexInChunk] = intentX[indexInChunk] * speedVal[indexInChunk]
				velY[indexInChunk] = intentY[indexInChunk] * speedVal[indexInChunk]
			}
		}
	},
})
