const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	getDirty,
	isBitSet,
	clearBit,
	setBit,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { health, lifecycleState, playerTag } = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')
const DEATH_ANIMATION_DURATION = 1

/**
 * Monitors entities with health and marks them as 'DYING' when their health drops to
 * zero or below. Bridges taking damage and entering the pooling/cleanup pipeline.
 */

const healthQuery = getQuery({
	with: [health, lifecycleState],
	modified: [health],
})

const playerQuery = getQuery({ with: [playerTag] })

let isActiveMaskId = getMaskId('isActive')
let isDyingMaskId = getMaskId('isDying')
let scratchBuffer = createScratchBuffer()

let playerId = 0n

ecs.registerTask({
	name: 'Health Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		playerId = playerQuery.getSingleEntity()
	},
})

ecs.registerTask({
	name: 'Health',
	frequency: 'logic',
	type: 'main_thread',
	reads: [health, lifecycleState],
	writes: [lifecycleState],
	function: () => {
		const changedChunkIds = healthQuery.getChunks()

		for (let i = 0; i < changedChunkIds.length; i++) {
			const chunkId = changedChunkIds[i]
			const healths = getComponentData(chunkId, health)
			const states = getComponentData(chunkId, lifecycleState)
			getEntities(chunkId)
			const changedCount = getDirty(chunkId, health, scratchBuffer)
			let wasChunkModified = false

			for (let j = 0; j < changedCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// Check if health has dropped to or below zero.
				if (healths.current[indexInChunk] <= 0) {
					// Only mark as DYING if it's currently ACTIVE (using the mask). This prevents
					// redundant commands for entities already dying or pooled.
					if (isBitSet(isActiveMaskId, chunkId, indexInChunk)) {
						// Transition from ACTIVE to DYING
						clearBit(isActiveMaskId, chunkId, indexInChunk)
						setBit(isDyingMaskId, chunkId, indexInChunk)
						states.state[indexInChunk] = LIFECYCLE.DYING
						states.timer[indexInChunk] = DEATH_ANIMATION_DURATION
						states.duration[indexInChunk] = DEATH_ANIMATION_DURATION
						markEntityDirty(chunkId, indexInChunk, lifecycleState)
						wasChunkModified = true
					}
				}
			}

			// If any entity in this chunk had its lifecycle state changed, we must perform a
			// broad-phase dirty mark so that reactive systems like PoolingSystem will process this chunk.
			if (wasChunkModified) {
				markComponentDirty(chunkId, lifecycleState)
			}
		}
	},
})
