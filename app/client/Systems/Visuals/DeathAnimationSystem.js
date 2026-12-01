const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	getEntityLocation,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	clearBit,
	setBit,
	markEntityDirty,
	markEntitiesDirtyById,
	markComponentDirty,
	compile,
	instantiate,
} from '@core/systemAPI.js'
const { stringInterningTable } = await import(`@client/Indirect/StringInterningTable.js`)

const {
	lifecycleState,
	scale,
	tint,
	visibility,
	triggersOnDeath,
	position,
	areaOfEffectDamage,
	explosiveDroneTag,
	lifetime,
	explosionEffectTag,
} = ecs.getComponentIDs()

const { Easing } = await import(`@core/utils/easing.js`)

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

const EXPLOSION_PREFAB_NAME = 'smallExplosionEffect'
const MAX_EXPLOSIONS_PER_FRAME = 100
const EXPLOSIVE_DRONE_INFLATION_SCALE = 2.5 // Inflates to 250% of original size



let isDyingMaskId = getMaskId('isDying')
let isDeadMaskId = getMaskId('isDead')
let isPooledMaskId = getMaskId('isPooled')
let isActiveMaskId = getMaskId('isActive')

const query = getQuery({
	with: [lifecycleState, scale, tint, visibility, position],
})
const pooledExplosionQuery = getQuery({
	with: [explosionEffectTag, lifecycleState], // Use the specific tag for pooling
})
let scratchBuffer = createScratchBuffer()
let availablePooledExplosions = []
let explosionPayload = null
let explosionMutators = null
let explosionsToSpawnCount = 0
let modifiedChunksForReactiveSystems = new Set()

ecs.registerTask({
	name: 'DeathAnimation Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// --- Explosion Pooling & Creation ---

		// Pre-compile the payload for creating NEW explosion effects.
		explosionPayload = compile(EXPLOSION_PREFAB_NAME, {
			count: MAX_EXPLOSIONS_PER_FRAME,
			overrides: {
				position: {}, // We will set this at runtime.
			},
		})
		explosionMutators = explosionPayload.buffers

		// A counter for batching NEW explosion spawns.
		explosionsToSpawnCount = 0

		// A set to track which chunks have had their components modified this frame for reuse.
		modifiedChunksForReactiveSystems = new Set()
	},
})

ecs.registerTask({
	name: 'DeathAnimation',
	frequency: 'logic',
	type: 'main_thread',
	reads: [lifecycleState, position, triggersOnDeath, areaOfEffectDamage, lifetime],
	writes: [lifecycleState, scale, tint, visibility],
	function: ({ deltaTime }) => {
		// Reset the new-spawn batch counter for this frame.
		explosionsToSpawnCount = 0
		modifiedChunksForReactiveSystems.clear()

		// Gather all available pooled explosions for this frame.
		_gatherPooledExplosions()

		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const states = getComponentData(chunkId, lifecycleState) // Still needed for timer/duration
			const isExplosiveChunk = !!getComponentData(chunkId, explosiveDroneTag)

			let wasScaleChunkModified = false
			let wasStateChunkModified = false
			let wasTintChunkModified = false
			let wasVisibilityChunkModified = false

			const dyingCount = getIndicesFromMask(isDyingMaskId, chunkId, scratchBuffer)

			for (let j = 0; j < dyingCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// If duration is 0, it's an instant death. Transition immediately.
				if (states.duration[indexInChunk] <= 0) {
					_transitionToDead(chunkId, indexInChunk)
					wasStateChunkModified = true
					wasVisibilityChunkModified = true
					wasScaleChunkModified = true
					wasTintChunkModified = true
					continue
				}

				const newTime = Math.max(0, states.timer[indexInChunk] - deltaTime)
				states.timer[indexInChunk] = newTime

				// Progress goes from 0 to 1 as timer goes from duration to 0
				const progress = 1.0 - newTime / states.duration[indexInChunk]
				const scales = getComponentData(chunkId, scale)
				const tints = getComponentData(chunkId, tint)

				if (isExplosiveChunk) {
					// Inflate animation for explosive drones
					const easedProgress = Easing.easeInQuad(progress)
					const newScale = 1.0 + easedProgress * (EXPLOSIVE_DRONE_INFLATION_SCALE - 1.0)
					scales.x[indexInChunk] = newScale
					scales.y[indexInChunk] = newScale

					// Tint to white/red to signal explosion
					tints.g[indexInChunk] = 1.0 - easedProgress
					tints.b[indexInChunk] = 1.0 - easedProgress
				} else {
					// Original scale down and fade out animation
					const newScale = 1.0 - progress
					scales.x[indexInChunk] = newScale
					scales.y[indexInChunk] = newScale
					tints.a[indexInChunk] = newScale
				}

				markEntityDirty(chunkId, indexInChunk, scale)
				markEntityDirty(chunkId, indexInChunk, tint)
				wasScaleChunkModified = true
				wasTintChunkModified = true

				if (newTime <= 0) {
					_transitionToDead(chunkId, indexInChunk)
					wasStateChunkModified = true
					wasVisibilityChunkModified = true
					wasTintChunkModified = true
					wasScaleChunkModified = true
				}
			}

			if (wasScaleChunkModified) markComponentDirty(chunkId, scale)
			if (wasTintChunkModified) markComponentDirty(chunkId, tint)
			if (wasStateChunkModified) markComponentDirty(chunkId, lifecycleState)
			if (wasVisibilityChunkModified) markComponentDirty(chunkId, visibility)
		}

		// After iterating all chunks, instantiate the batched explosions.
		if (explosionsToSpawnCount > 0) {
			instantiate(explosionPayload, explosionsToSpawnCount)
		}

		// After processing, mark the chunks containing reused explosions as dirty for reactive systems.
		for (const chunkId of modifiedChunksForReactiveSystems) {
			markComponentDirty(chunkId, lifecycleState)
			markComponentDirty(chunkId, tint)
			markComponentDirty(chunkId, visibility)
		}
	},
})

function _gatherPooledExplosions() {
	availablePooledExplosions.length = 0
	const chunkIds = pooledExplosionQuery.getChunks()
	for (const chunkId of chunkIds) {
		const entities = getEntities(chunkId)
		const pooledCount = getIndicesFromMask(isPooledMaskId, chunkId, scratchBuffer)
		for (let i = 0; i < pooledCount; i++) {
			const indexInChunk = scratchBuffer[i]
			availablePooledExplosions.push(entities[indexInChunk])
		}
	}
}

function _transitionToDead(chunkId, indexInChunk) {
	const deathTriggers = getComponentData(chunkId, triggersOnDeath)
	const positions = getComponentData(chunkId, position)

	// If the entity has a death trigger, add it to our spawn batch.
	if (deathTriggers) {
		const prefabRef = deathTriggers.prefabRef[indexInChunk]

		const effectPrefabName = stringInterningTable.get(prefabRef)
		if (effectPrefabName === EXPLOSION_PREFAB_NAME && explosionsToSpawnCount < MAX_EXPLOSIONS_PER_FRAME) {
			const posX = positions.x[indexInChunk]
			const posY = positions.y[indexInChunk]
			// Prioritize reusing a pooled explosion.
			if (availablePooledExplosions.length > 0) {
				const explosionId = availablePooledExplosions.pop()
				_reuseExplosion(explosionId, posX, posY)
			} else if (explosionsToSpawnCount < MAX_EXPLOSIONS_PER_FRAME) {
				// Fallback to creating a new one if the pool is empty.
				const spawnIndex = explosionsToSpawnCount++
				explosionMutators.position.x[spawnIndex] = posX
				explosionMutators.position.y[spawnIndex] = posY
			}
		}
	}

	// Transition from DYING to DEAD
	clearBit(isDyingMaskId, chunkId, indexInChunk)
	setBit(isDeadMaskId, chunkId, indexInChunk)

	const states = getComponentData(chunkId, lifecycleState)
	const scales = getComponentData(chunkId, scale)
	const visibilities = getComponentData(chunkId, visibility)
	const tints = getComponentData(chunkId, tint)

	states.state[indexInChunk] = LIFECYCLE.DEAD

	// Final state: invisible, full alpha (for reuse), default tint, and default scale.
	scales.x[indexInChunk] = 1.0
	scales.y[indexInChunk] = 1.0
	visibilities.isVisible[indexInChunk] = 0
	tints.r[indexInChunk] = 1.0
	tints.g[indexInChunk] = 1.0
	tints.b[indexInChunk] = 1.0
	tints.a[indexInChunk] = 1.0

	markEntityDirty(chunkId, indexInChunk, lifecycleState)
	markEntityDirty(chunkId, indexInChunk, visibility)
	markEntityDirty(chunkId, indexInChunk, tint)
	markEntityDirty(chunkId, indexInChunk, scale)
}

function _reuseExplosion(entityId, newX, newY) {
	const location = getEntityLocation(entityId)
	if (!location) return
	const { chunkId, indexInChunk } = location

	const states = getComponentData(chunkId, lifecycleState)
	const visibilities = getComponentData(chunkId, visibility)
	const positions = getComponentData(chunkId, position)
	const aoeDatas = getComponentData(chunkId, areaOfEffectDamage)
	const lifetimes = getComponentData(chunkId, lifetime)

	// Reset state for reuse
	// Manually flip the state bits for this reused entity.
	clearBit(isPooledMaskId, chunkId, indexInChunk)
	setBit(isActiveMaskId, chunkId, indexInChunk)

	states.state[indexInChunk] = LIFECYCLE.ACTIVE
	visibilities.isVisible[indexInChunk] = 1
	positions.x[indexInChunk] = newX
	positions.y[indexInChunk] = newY
	aoeDatas.hasApplied[indexInChunk] = 0
	lifetimes.timer[indexInChunk] = lifetimes.duration[indexInChunk] // Reset timer to its full duration

	// Mark trackable components as dirty for same-frame reactivity.
	// Narrow-phase marking for specific entities.
	markEntitiesDirtyById(entityId, [lifecycleState, visibility, tint])
	// Broad-phase marking for the chunk, so reactive systems pick it up.
	modifiedChunksForReactiveSystems.add(chunkId)
}
