const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')


const { lifecycleState, hitFlash } = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * The final step of entity pooling: transitions entities whose state is 'DEAD' (set
 * by HealthSystem, ProjectileLifetimeSystem, ...) to 'POOLED'. A non-structural data
 * change that decouples "deciding to die" from "entering the pool".
 */

const poolableQuery = ecs.getQuery({
	with: [lifecycleState],
})

let isDeadMaskId = ecs.getMaskId('isDead')
let isPooledMaskId = ecs.getMaskId('isPooled')
let scratchBuffer = ecs.createScratchBuffer()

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
			const states = ecs.getComponentData(chunkId, lifecycleState)
			const hitFlashes = ecs.getComponentData(chunkId, hitFlash) // May be undefined
			let wasChunkModified = false

			const deadCount = ecs.getIndicesFromMask(isDeadMaskId, chunkId, scratchBuffer)

			for (let j = 0; j < deadCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// Transition from DEAD to POOLED
				ecs.clearBit(isDeadMaskId, chunkId, indexInChunk)
				ecs.setBit(isPooledMaskId, chunkId, indexInChunk)
				states.state[indexInChunk] = LIFECYCLE.POOLED
				ecs.markEntityDirty(chunkId, indexInChunk, lifecycleState)

				// If the entity has a hitFlash component and it's enabled, disable it upon pooling.
				if (hitFlashes && ecs.isComponentEnabled(chunkId, indexInChunk, hitFlash)) {
					ecs.disableComponent(chunkId, indexInChunk, hitFlash)
				}
				wasChunkModified = true
			}

			if (wasChunkModified) {
				ecs.markComponentDirty(chunkId, lifecycleState)
			}
		}
	},
})

