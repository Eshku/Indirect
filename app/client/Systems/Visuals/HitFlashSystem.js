const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	createScratchBuffer,
	getEnabled,
	disableComponent,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { hitFlash, tint } = ecs.getComponentIDs()

/**
 * A self-contained system that manages the "hit flash" visual effect.
 * When an entity's `hitFlash` component is enabled (typically by `DamageSystem`),
 * this system takes over. It is responsible for the entire lifecycle of the effect:
 * 1. Ticking down the `hitFlash.timer`.
 * 2. Applying a red tint based on the timer's progress.
 * 3. Resetting the tint to white and disabling the `hitFlash` component upon completion.
 */



const query = getQuery({
	with: [hitFlash, tint],
})
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'HitFlash',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [hitFlash],
	writes: [tint],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const flashes = getComponentData(chunkId, hitFlash)
			const tints = getComponentData(chunkId, tint)
			let wasChunkModified = false

			// Get only the entities where the hitFlash component is currently enabled.
			const enabledCount = getEnabled(chunkId, hitFlash, scratchBuffer)

			for (let j = 0; j < enabledCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// 1. Tick down the timer.
				const newTime = Math.max(0, flashes.timer[indexInChunk] - deltaTime)
				flashes.timer[indexInChunk] = newTime

				if (newTime <= 0) {
					// 2. Effect has expired. Reset tint and disable the component.
					disableComponent(chunkId, indexInChunk, hitFlash)

					// Only reset if it's not already white to avoid redundant writes.
					if (tints.g[indexInChunk] < 1.0 || tints.b[indexInChunk] < 1.0) {
						tints.r[indexInChunk] = 1.0
						tints.g[indexInChunk] = 1.0
						tints.b[indexInChunk] = 1.0
						markEntityDirty(chunkId, indexInChunk, tint)
						wasChunkModified = true
					}
				} else {
					// 3. Effect is active. Apply the red tint.
					// 'progress' goes from 1 (at the start) down to 0 (at the end).
					const progress = newTime / flashes.duration[indexInChunk]
					tints.r[indexInChunk] = 1.0
					tints.g[indexInChunk] = 1.0 - progress
					tints.b[indexInChunk] = 1.0 - progress
					markEntityDirty(chunkId, indexInChunk, tint)
					wasChunkModified = true
				}
			}

			if (wasChunkModified) markComponentDirty(chunkId, tint)
		}
	},
})
