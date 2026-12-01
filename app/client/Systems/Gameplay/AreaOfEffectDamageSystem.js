const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	getComponentData,
	getEntities,
	getMaskId,
	createScratchBuffer,
	getIndicesFromMask,
	isBitSet,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { areaOfEffectDamage, position, damage, damageable, damageCollisionBuffer, collisionLayer, lifecycleState } =
	ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

const MAX_AOE_RESULTS = 256

const aoeQuery = getQuery({
	with: [areaOfEffectDamage, position, damage, lifecycleState],
})

const gridQueryResult = {
	count: 0,
	capacity: MAX_AOE_RESULTS,
	entityIds: new BigUint64Array(MAX_AOE_RESULTS),
	chunkIds: new Uint16Array(MAX_AOE_RESULTS),
	entityIndices: new Uint16Array(MAX_AOE_RESULTS),
}
let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()
// -- reactive tracking --
const modifiedBufferChunks = new Set()

// Initialize the shared main-thread grid at module load (managers are ready by then).
let grid = engine.getSpatialHashGrid()

ecs.registerTask({
	name: 'AreaOfEffectDamage',
	frequency: 'logic',
	type: 'main_thread',
	reads: [areaOfEffectDamage, position, damage, collisionLayer, lifecycleState],
	writes: [areaOfEffectDamage, damageCollisionBuffer],
	function: () => {
		modifiedBufferChunks.clear()

		const aoeChunkIds = aoeQuery.getChunks()
		for (let i = 0; i < aoeChunkIds.length; i++) {
			const chunkId = aoeChunkIds[i]
			const aoeEntities = getEntities(chunkId)
			const aoePositions = getComponentData(chunkId, position)
			const aoeDatas = getComponentData(chunkId, areaOfEffectDamage)

			const activeAoeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeAoeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				// Only process AoE effects that have not been applied yet.
				if (aoeDatas.hasApplied[indexInChunk] === 1) continue

				const aoeEntityId = aoeEntities[indexInChunk]
				const x = aoePositions.x[indexInChunk]
				const y = aoePositions.y[indexInChunk]
				const radius = aoeDatas.radius[indexInChunk]
				const mask = aoeDatas.mask[indexInChunk]

				grid.queryRadius(x, y, radius, gridQueryResult)

				for (let k = 0; k < gridQueryResult.count; k++) {
					const targetId = gridQueryResult.entityIds[k]
					const targetChunkId = gridQueryResult.chunkIds[k]
					const targetIndexInChunk = gridQueryResult.entityIndices[k]

					if (targetId === aoeEntityId) continue

					if (!isBitSet(isActiveMaskId, targetChunkId, targetIndexInChunk)) continue

					if (!getComponentData(targetChunkId, damageable)) continue
					if (!getComponentData(targetChunkId, damageCollisionBuffer)) continue

					const targetLayers = getComponentData(targetChunkId, collisionLayer)
					const targetGroup = 1 << (targetLayers.group[targetIndexInChunk] - 1)
					if (!(targetGroup & mask)) continue

					writeToDamageBuffer(targetChunkId, targetIndexInChunk, aoeEntityId)
				}

				aoeDatas.hasApplied[indexInChunk] = 1
			}
		}

		for (const chunkId of modifiedBufferChunks) {
			markComponentDirty(chunkId, damageCollisionBuffer)
		}
	},
})

function writeToDamageBuffer(chunkId, indexInChunk, damagerId) {
	const buffers = getComponentData(chunkId, damageCollisionBuffer)
	const count = buffers.count[indexInChunk]
	if (count >= 8) return

	buffers[`event${count}`][indexInChunk] = damagerId
	buffers.count[indexInChunk]++
	markEntityDirty(chunkId, indexInChunk, damageCollisionBuffer)
	modifiedBufferChunks.add(chunkId)
}
