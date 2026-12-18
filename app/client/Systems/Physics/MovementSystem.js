const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')


const { velocity, speed, movementIntent } = ecs.getComponentIDs()

/**
 * Translates each entity's desired normalized direction vector (`MovementIntent`)
 * into a velocity, which `ApplyVelocity` then integrates into position.
 */

const query = ecs.getQuery({
	with: [velocity, speed, movementIntent],
})

let isActiveMaskId = ecs.getMaskId('isActive')
let scratchBuffer = ecs.createScratchBuffer()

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
			const velocityArrays = ecs.getComponentData(chunkId, velocity)
			const intentArrays = ecs.getComponentData(chunkId, movementIntent)
			const speedArrays = ecs.getComponentData(chunkId, speed)

			const velX = velocityArrays.x
			const velY = velocityArrays.y
			const intentX = intentArrays.desiredX
			const intentY = intentArrays.desiredY
			const speedVal = speedArrays.value

			const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				velX[indexInChunk] = intentX[indexInChunk] * speedVal[indexInChunk]
				velY[indexInChunk] = intentY[indexInChunk] * speedVal[indexInChunk]
			}
		}
	},
})

