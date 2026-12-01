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
	isComponentEnabled,
	disableComponent,
} from '@core/systemAPI.js'

const { lifecycleState, hitFlash } = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * The final step of entity pooling: transitions entities whose state is 'DEAD' (set
 * by HealthSystem, ProjectileLifetimeSystem, ...) to 'POOLED'. A non-structural data
 * change that decouples "deciding to die" from "entering the pool".
 */

const poolableQuery = getQuery({
	with: [lifecycleState],
})

let isDeadMaskId = getMaskId('isDead')
let isPooledMaskId = getMaskId('isPooled')
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'Pooling',
	frequency: 'logic',
	type: 'main_thread',
	reads: [lifecycleState],
	writes: [lifecycleState],
	function: () => {
		const chunkIds = poolableQuery.getChunks()

		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const states = getComponentData(chunkId, lifecycleState)
			const hitFlashes = getComponentData(chunkId, hitFlash) // May be undefined
			let wasChunkModified = false

			const deadCount = getIndicesFromMask(isDeadMaskId, chunkId, scratchBuffer)

			for (let j = 0; j < deadCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// Transition from DEAD to POOLED
				clearBit(isDeadMaskId, chunkId, indexInChunk)
				setBit(isPooledMaskId, chunkId, indexInChunk)
				states.state[indexInChunk] = LIFECYCLE.POOLED
				markEntityDirty(chunkId, indexInChunk, lifecycleState)

				// If the entity has a hitFlash component and it's enabled, disable it upon pooling.
				if (hitFlashes && isComponentEnabled(chunkId, indexInChunk, hitFlash)) {
					disableComponent(chunkId, indexInChunk, hitFlash)
				}
				wasChunkModified = true
			}

			if (wasChunkModified) {
				markComponentDirty(chunkId, lifecycleState)
			}
		}
	},
})
