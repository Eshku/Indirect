const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
} from '@core/systemAPI.js'

const { position, velocity } = ecs.getComponentIDs()
const { lifecycleState } = ecs.getComponentIDs()

/**
 * A final-pass physics task that integrates velocity into position. Runs after all
 * systems that modify velocity (Movement, EnemyAI, ...) but before collision, so the
 * final position reflects the fully-calculated velocity for the frame.
 */



const query = getQuery({
	with: [position, velocity, lifecycleState],
})
let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'ApplyVelocity',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		// High-volatility: assumes most entities are moving. No reactive query, no
		// dirty marking. SyncTransforms (visuals) also non-reactive.
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const posArrays = getComponentData(chunkId, position)
			const velArrays = getComponentData(chunkId, velocity)

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				posArrays.x[indexInChunk] += velArrays.x[indexInChunk] * deltaTime
				posArrays.y[indexInChunk] += velArrays.y[indexInChunk] * deltaTime
			}
		}
	},
	reads: [velocity],
	writes: [position],
})

