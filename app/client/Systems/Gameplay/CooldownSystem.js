const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery, getComponentData, createScratchBuffer, getEnabled, disableComponent } from '@core/systemAPI.js'

const { weaponCooldown } = ecs.getComponentIDs()

/**
 * A generic task that decrements all enabled cooldown timers, disabling each
 * cooldown component when its timer reaches zero.
 */



const query = getQuery({
	with: [weaponCooldown],
})
// -- scratch --
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'Cooldown',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const timers = getComponentData(chunkId, weaponCooldown).timer
			const enabledCount = getEnabled(chunkId, weaponCooldown, scratchBuffer)

			// Only iterate over entities whose cooldown component is enabled.
			for (let j = 0; j < enabledCount; j++) {
				const indexInChunk = scratchBuffer[j]

				timers[indexInChunk] = Math.max(0, timers[indexInChunk] - deltaTime)
				if (timers[indexInChunk] <= 0) {
					// The cooldown has finished. Disable the component so we don't
					// process it again until it's reset.
					disableComponent(chunkId, indexInChunk, weaponCooldown)
				}
			}
		}
	},
	writes: [weaponCooldown],
})
