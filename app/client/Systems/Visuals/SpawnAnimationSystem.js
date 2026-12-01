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

const { lifecycleState, scale, tint } = ecs.getComponentIDs()
const { Easing } = await import(`@core/utils/easing.js`)

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * Animates entities in the SPAWNING lifecycle state: scale "pop" (elastic ease)
 * and alpha fade-in, transitioning to ACTIVE when the spawn timer expires.
 *
 */

const query = getQuery({
	with: [lifecycleState, scale, tint],
})

let isSpawningMaskId = getMaskId('isSpawning')
let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'SpawnAnimation',
	frequency: 'logic',
	type: 'main_thread',
	reads: [lifecycleState],
	writes: [lifecycleState, scale, tint],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const states = getComponentData(chunkId, lifecycleState)
			const scales = getComponentData(chunkId, scale)
			const tints = getComponentData(chunkId, tint)
			let wasScaleChunkModified = false
			let wasStateChunkModified = false
			let wasTintChunkModified = false

			// Get indices of entities in the SPAWNING state for this chunk.
			const spawningCount = getIndicesFromMask(isSpawningMaskId, chunkId, scratchBuffer)

			for (let j = 0; j < spawningCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const newTime = Math.max(0, states.timer[indexInChunk] - deltaTime)
				states.timer[indexInChunk] = newTime

				// Progress goes from 0 to 1 as timer goes from duration to 0.
				const progress = 1.0 - newTime / states.duration[indexInChunk]

				// --- Scale Animation (with "pop" effect) ---
				// Use an "elastic" easing to create a satisfying "wobble" or "boing" effect as the entity spawns.
				const scaleProgress = Easing.easeOutElastic(progress)
				const newScale = 0.01 + scaleProgress * 0.99 // Map 0-1 to 0.01-1.0, allowing overshoot
				scales.x[indexInChunk] = newScale
				scales.y[indexInChunk] = newScale
				markEntityDirty(chunkId, indexInChunk, scale)
				wasScaleChunkModified = true

				// --- Alpha Animation (simple fade-in) ---
				const alphaProgress = Easing.easeOutQuad(progress) // A standard smooth fade-in.
				tints.a[indexInChunk] = alphaProgress
				markEntityDirty(chunkId, indexInChunk, tint)
				wasTintChunkModified = true

				if (newTime <= 0) {
					// Transition from SPAWNING to ACTIVE
					clearBit(isSpawningMaskId, chunkId, indexInChunk)
					setBit(isActiveMaskId, chunkId, indexInChunk)
					states.state[indexInChunk] = LIFECYCLE.ACTIVE
					// Ensure final scale is exactly 1.0
					scales.x[indexInChunk] = 1.0
					scales.y[indexInChunk] = 1.0
					tints.a[indexInChunk] = 1.0
					markEntityDirty(chunkId, indexInChunk, lifecycleState)
					wasStateChunkModified = true
				}
			}
			//!...
			if (wasScaleChunkModified) {
				markComponentDirty(chunkId, scale)
			}

			if (wasStateChunkModified) {
				markComponentDirty(chunkId, lifecycleState)
			}

			if (wasTintChunkModified) {
				markComponentDirty(chunkId, tint)
			}
		}
	},
})
