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
	isComponentEnabled,
	enableComponent,
	markEntityDirty,
	markComponentDirty,
} from '@core/systemAPI.js'

const { damageCollisionBuffer, damageable, damage, health, lifecycleState, hitFlash, hitHistory, immunity, playerTag } =
	ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

/**
 * Applies damage to entities based on collision events.
 * It has specialized, optimized paths for handling player damage (single-target,
 * invulnerability frames) and non-player damage (multi-target, accumulation).
 */

const playerQuery = getQuery({
	with: [playerTag, damageable, health, damageCollisionBuffer, lifecycleState, hitFlash, immunity],
	modified: [damageCollisionBuffer],
})

const receiversQuery = getQuery({
	with: [damageable, health, damageCollisionBuffer, lifecycleState, hitFlash],
	without: [playerTag],
	modified: [damageCollisionBuffer],
})

const damagersQuery = getQuery({
	with: [damage, lifecycleState],
})

const piercingDamagersQuery = getQuery({
	with: [hitHistory, lifecycleState],
})


const damageCache = new Map()
const hitHistoryChunkCache = new Map()
const hitHistoryIndexCache = new Map()
const modifiedHealthChunks = new Set()
const damagersToUpdate = new Set()

let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()

let accumulatedDamage = 0
let foundDamageValue = 0
let foundDamagerId = null

ecs.registerTask({
	name: 'Damage',
	frequency: 'logic',
	type: 'main_thread',
	reads: [health, damageCollisionBuffer, lifecycleState, damage, hitFlash, immunity, playerTag],
	writes: [health, hitHistory, immunity, hitFlash],
	function: () => {
		modifiedHealthChunks.clear()

		// --- 1. Gather Phase ---
		_cacheDamagerData()

		// --- 2. Scatter Phase ---
		_processPlayer()
		_processReceivers()

		// --- 3. Broad-Phase Dirty Marking ---
		for (const chunkId of modifiedHealthChunks) {
			markComponentDirty(chunkId, health)
		}
	},
})

function _cacheDamagerData() {
	damageCache.clear()
	const damagerChunkIds = damagersQuery.getChunks()
	for (let i = 0; i < damagerChunkIds.length; i++) {
		const chunkId = damagerChunkIds[i]
		const damages = getComponentData(chunkId, damage)
		const entities = getEntities(chunkId)
		const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
		for (let j = 0; j < activeCount; j++) {
			const indexInChunk = scratchBuffer[j]
			damageCache.set(entities[indexInChunk], damages.value[indexInChunk])
		}
	}

	hitHistoryChunkCache.clear()
	hitHistoryIndexCache.clear()
	const piercingChunkIds = piercingDamagersQuery.getChunks()
	for (let i = 0; i < piercingChunkIds.length; i++) {
		const chunkId = piercingChunkIds[i]
		const entities = getEntities(chunkId)
		const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
		for (let j = 0; j < activeCount; j++) {
			const indexInChunk = scratchBuffer[j]
			const entityId = entities[indexInChunk]
			hitHistoryChunkCache.set(entityId, chunkId)
			hitHistoryIndexCache.set(entityId, indexInChunk)
		}
	}
}

function _processPlayer() {
	const playerChunkIds = playerQuery.getChunks()
	if (playerChunkIds.length === 0) return

	const playerChunkId = playerChunkIds[0]
	const changedCount = getDirty(playerChunkId, damageCollisionBuffer, scratchBuffer)

	if (changedCount === 0) return

	const isPlayerActive = isBitSet(isActiveMaskId, playerChunkId, 0)
	const isPlayerInvulnerable = isComponentEnabled(playerChunkId, 0, immunity)

	if (isPlayerActive && !isPlayerInvulnerable) {
		_applyDamageToPlayer(playerChunkId)
	}
}

function _applyDamageToPlayer(playerChunkId) {
	_findFirstDamager(playerChunkId)

	if (foundDamageValue > 0) {
		const healths = getComponentData(playerChunkId, health)
		healths.current[0] -= foundDamageValue
		markEntityDirty(playerChunkId, 0, health)
		modifiedHealthChunks.add(playerChunkId)
		_triggerPlayerInvulnerability(playerChunkId)
		_triggerHitFlash(getEntities(playerChunkId)[0], playerChunkId, 0)
	}
}

function _processReceivers() {
	const receiverChunkIds = receiversQuery.getChunks()
	for (let i = 0; i < receiverChunkIds.length; i++) {
		const chunkId = receiverChunkIds[i]
		// Get only the indices of entities whose collision buffer has changed.
		const changedCount = getDirty(chunkId, damageCollisionBuffer, scratchBuffer)

		for (let j = 0; j < changedCount; j++) {
			const indexInChunk = scratchBuffer[j]

			// Only process entities that are currently active.
			if (isBitSet(isActiveMaskId, chunkId, indexInChunk)) {
				_applyDamageToReceiver(chunkId, indexInChunk)
			}
		}
	}
}

function _applyDamageToReceiver(chunkId, indexInChunk) {
	const receiverEntityId = getEntities(chunkId)[indexInChunk]

	// This method now has a side effect: it populates `accumulatedDamage`
	// and `damagersToUpdate` instead of returning a new object.
	_accumulateDamageForReceiver(receiverEntityId, chunkId, indexInChunk)

	if (accumulatedDamage > 0) {
		const healths = getComponentData(chunkId, health)
		const newHealth = healths.current[indexInChunk] - accumulatedDamage

		healths.current[indexInChunk] = newHealth
		markEntityDirty(chunkId, indexInChunk, health)
		modifiedHealthChunks.add(chunkId)

		//show red tint unconditionally.
		_triggerHitFlash(receiverEntityId, chunkId, indexInChunk)

		// Update hit history for all damagers that landed a hit.
		for (const damagerId of damagersToUpdate) {
			_recordPiercingHit(damagerId, receiverEntityId)
		}
	}
}

function _accumulateDamageForReceiver(receiverEntityId, chunkId, indexInChunk) {
	// Reset the shared state for this entity.
	accumulatedDamage = 0
	damagersToUpdate.clear()

	const buffers = getComponentData(chunkId, damageCollisionBuffer)
	const collisionCount = buffers.count[indexInChunk]

	if (collisionCount === 0) {
		return // No damage to accumulate.
	}
	// This loop avoids allocating a temporary array for the events,
	// using a switch for maximum performance.
	for (let j = 0; j < collisionCount; j++) {
		let damagerEntityId
		switch (j) {
			case 0:
				damagerEntityId = buffers.event0[indexInChunk]
				break
			case 1:
				damagerEntityId = buffers.event1[indexInChunk]
				break
			case 2:
				damagerEntityId = buffers.event2[indexInChunk]
				break
			case 3:
				damagerEntityId = buffers.event3[indexInChunk]
				break
			case 4:
				damagerEntityId = buffers.event4[indexInChunk]
				break
			case 5:
				damagerEntityId = buffers.event5[indexInChunk]
				break
			case 6:
				damagerEntityId = buffers.event6[indexInChunk]
				break
			case 7:
				damagerEntityId = buffers.event7[indexInChunk]
				break
		}

		// Skip if we have already processed this damager for this receiver this frame,
		// or if the damagers hit history shows it already hit this receiver.
		if (damagersToUpdate.has(damagerEntityId) || _isPiercingHitInvalid(damagerEntityId, receiverEntityId)) {
			continue
		}

		const damageValue = damageCache.get(damagerEntityId)
		if (damageValue > 0) {
			accumulatedDamage += damageValue
			damagersToUpdate.add(damagerEntityId)
		}
	}
}

function _findFirstDamager(playerChunkId) {
	foundDamageValue = 0
	foundDamagerId = null

	const buffers = getComponentData(playerChunkId, damageCollisionBuffer)
	const collisionCount = buffers.count[0]

	for (let i = 0; i < collisionCount; i++) {
		let damagerId
		switch (i) {
			case 0:
				damagerId = buffers.event0[0]
				break
			case 1:
				damagerId = buffers.event1[0]
				break
			case 2:
				damagerId = buffers.event2[0]
				break
			case 3:
				damagerId = buffers.event3[0]
				break
			case 4:
				damagerId = buffers.event4[0]
				break
			case 5:
				damagerId = buffers.event5[0]
				break
			case 6:
				damagerId = buffers.event6[0]
				break
			case 7:
				damagerId = buffers.event7[0]
				break
		}

		const damageValue = damageCache.get(damagerId)
		if (damageValue > 0) {
			foundDamageValue = damageValue
			foundDamagerId = damagerId
			return
		}
	}
}

function _triggerPlayerInvulnerability(playerChunkId) {
	const immunities = getComponentData(playerChunkId, immunity)
	immunities.timer[0] = immunities.duration[0]
	enableComponent(playerChunkId, 0, immunity)
}

function _triggerHitFlash(receiverEntityId, chunkId, indexInChunk) {
	const hitFlashes = getComponentData(chunkId, hitFlash)

	hitFlashes.timer[indexInChunk] = hitFlashes.duration[indexInChunk]
	enableComponent(chunkId, indexInChunk, hitFlash)
}

function _isPiercingHitInvalid(damagerId, receiverId) {
	const historyChunkId = hitHistoryChunkCache.get(damagerId)
	if (!historyChunkId) {
		// This is not a piercing projectile, so it cannot have a "hit history".
		return false // It can hit.
	}

	const indexInChunk = hitHistoryIndexCache.get(damagerId)
	const histories = getComponentData(historyChunkId, hitHistory)
	const count = histories.count[indexInChunk]

	if (count === 0) {
		return false
	}

	// Unroll the loop for maximum performance. This is safe because flat_array has a fixed capacity.
	// A switch with fall-through is a clean way to write this.
	switch (count) {
		default: // For any count >= 16
		case 16:
			if (histories.event15[indexInChunk] === receiverId) return true
		case 15:
			if (histories.event14[indexInChunk] === receiverId) return true
		case 14:
			if (histories.event13[indexInChunk] === receiverId) return true
		case 13:
			if (histories.event12[indexInChunk] === receiverId) return true
		case 12:
			if (histories.event11[indexInChunk] === receiverId) return true
		case 11:
			if (histories.event10[indexInChunk] === receiverId) return true
		case 10:
			if (histories.event9[indexInChunk] === receiverId) return true
		case 9:
			if (histories.event8[indexInChunk] === receiverId) return true
		case 8:
			if (histories.event7[indexInChunk] === receiverId) return true
		case 7:
			if (histories.event6[indexInChunk] === receiverId) return true
		case 6:
			if (histories.event5[indexInChunk] === receiverId) return true
		case 5:
			if (histories.event4[indexInChunk] === receiverId) return true
		case 4:
			if (histories.event3[indexInChunk] === receiverId) return true
		case 3:
			if (histories.event2[indexInChunk] === receiverId) return true
		case 2:
			if (histories.event1[indexInChunk] === receiverId) return true
		case 1:
			if (histories.event0[indexInChunk] === receiverId) return true
	}

	return false // Not in the history.
}

/**
 * If a damager is a piercing projectile, this adds the receiver ID to its hit history.
 */
function _recordPiercingHit(damagerId, receiverId) {
	const historyChunkId = hitHistoryChunkCache.get(damagerId)
	if (!historyChunkId) {
		return // Does not have the component.
	}

	const indexInChunk = hitHistoryIndexCache.get(damagerId)
	const histories = getComponentData(historyChunkId, hitHistory)
	const count = histories.count[indexInChunk]
	const capacity = histories.capacity[indexInChunk]

	if (count >= capacity) {
		return // Buffer is full.
	}

	// Direct Write: Update the component data in-place.
	const newIndex = count
	histories.count[indexInChunk] = count + 1
	switch (newIndex) {
		case 0:
			histories.event0[indexInChunk] = receiverId
			break
		case 1:
			histories.event1[indexInChunk] = receiverId
			break
		case 2:
			histories.event2[indexInChunk] = receiverId
			break
		case 3:
			histories.event3[indexInChunk] = receiverId
			break
		case 4:
			histories.event4[indexInChunk] = receiverId
			break
		case 5:
			histories.event5[indexInChunk] = receiverId
			break
		case 6:
			histories.event6[indexInChunk] = receiverId
			break
		case 7:
			histories.event7[indexInChunk] = receiverId
			break
		case 8:
			histories.event8[indexInChunk] = receiverId
			break
		case 9:
			histories.event9[indexInChunk] = receiverId
			break
		case 10:
			histories.event10[indexInChunk] = receiverId
			break
		case 11:
			histories.event11[indexInChunk] = receiverId
			break
		case 12:
			histories.event12[indexInChunk] = receiverId
			break
		case 13:
			histories.event13[indexInChunk] = receiverId
			break
		case 14:
			histories.event14[indexInChunk] = receiverId
			break
		case 15:
			histories.event15[indexInChunk] = receiverId
			break
	}

	markEntityDirty(historyChunkId, indexInChunk, hitHistory)
}
