const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	createScratchBuffer,
	getEnabled,
	disableComponent,
} from '@core/systemAPI.js'

const { immunity } = ecs.getComponentIDs()

/**
 * Ticks down the timer for active 'immunity' effects and disables them when they
 * expire. Separates timing logic from any visual effects associated with immunity.
 */



const query = getQuery({
	with: [immunity],
})
// -- scratch --
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'ImmunityTimer',
	frequency: 'logic',
	type: 'main_thread',
	reads: [immunity],
	writes: [immunity],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const immunities = getComponentData(chunkId, immunity)
			getEntities(chunkId) // kept for parity with the original loop

			const enabledCount = getEnabled(chunkId, immunity, scratchBuffer)

			for (let j = 0; j < enabledCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const newTime = Math.max(0, immunities.timer[indexInChunk] - deltaTime)
				immunities.timer[indexInChunk] = newTime

				if (newTime <= 0) {
					disableComponent(chunkId, indexInChunk, immunity)
				}
			}
		}
	},
})
