const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	clearBit,
	setBit,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { lifetime, lifecycleState, visibility, tint } = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')
const DEATH_ANIMATION_DURATION = 0.25 // A short, snappy animation for effects fizzling out.

/**
 * Destroys entities after their `lifetime` component's timer expires (transitioning
 * them to the DYING state so a death animation can play).
 */

const query = getQuery({
	with: [lifetime, lifecycleState, visibility, tint],
})

let isActiveMaskId = getMaskId('isActive')
let isDyingMaskId = getMaskId('isDying')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'Lifetime',
	frequency: 'logic',
	type: 'main_thread',
	reads: [lifetime, lifecycleState],
	writes: [lifecycleState],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()

		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const lifetimes = getComponentData(chunkId, lifetime)
			const states = getComponentData(chunkId, lifecycleState)
			let wasChunkModified = false

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]
				const newTime = Math.max(0, lifetimes.timer[indexInChunk] - deltaTime)
				lifetimes.timer[indexInChunk] = newTime

				if (newTime <= 0) {
					//  transition to DYING to trigger a death animation.
					clearBit(isActiveMaskId, chunkId, indexInChunk)
					setBit(isDyingMaskId, chunkId, indexInChunk)
					states.state[indexInChunk] = LIFECYCLE.DYING
					states.timer[indexInChunk] = DEATH_ANIMATION_DURATION
					states.duration[indexInChunk] = DEATH_ANIMATION_DURATION
					markEntityDirty(chunkId, indexInChunk, lifecycleState)
					wasChunkModified = true
				}
			}
			if (wasChunkModified) {
				markComponentDirty(chunkId, lifecycleState)
			}
		}
	},
})
