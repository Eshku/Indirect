const ecs = await import('@core/ecs.js')

const {
	playerTag,
	shootingIntent,
	playerWeaponStats,
	weaponCooldown,
	position,
	owner,
	velocity,
	distanceTraveled,
	lifecycleState,
	cursorTag,
	rotation,
	playerProjectile,
	range,
	damage,
	hitHistory,
	viewable,
	visibility,
	spriteDescriptor,
	renderLayer,
} = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')
const PROJECTILE_SPAWN_OFFSET = 64 // Half the projectile's depth (128/2) to spawn it at the player's edge.

const _tmpLocation = { archetypeId: 0, chunkId: 0, indexInChunk: 0 }

/**
 * Handles the player's firing action.
 * It reads the shooting intent, checks for cooldown, and creates a new projectile
 * entity that moves towards the cursor.
 */

const playerQuery = ecs.getQuery({
	with: [playerTag, shootingIntent, playerWeaponStats, weaponCooldown, position],
})

const pooledProjectileQuery = ecs.getQuery({
	with: [playerProjectile, lifecycleState],
})

const cursorQuery = ecs.getQuery({
	with: [cursorTag, position],
})

let isPooledMaskId = ecs.getMaskId('isPooled')
let isActiveMaskId = ecs.getMaskId('isActive')
let scratchBuffer = ecs.createScratchBuffer()

let playerId = 0n
let cursorId = 0n
// -- pre-compiled payload --
let projectilePayload = null
let projectileMutators = null

ecs.registerTask({
	name: 'PlayerWeapon Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// Cache IDs
		playerId = playerQuery.getSingleEntity()
		cursorId = cursorQuery.getSingleEntity()

		// Pre-compile full projectile entity for maximum creation performance.
		// We will use mutators to set dynamic values (position, velocity, owner) at fire time.
		projectilePayload = ecs.compile('slashingArc')
		projectileMutators = projectilePayload.buffers
	},
})

ecs.registerTask({
	name: 'PlayerWeapon',
	frequency: 'logic',
	type: 'main_thread',
	reads: [shootingIntent, playerWeaponStats, position, weaponCooldown, cursorTag, lifecycleState],
	writes: [weaponCooldown],
	function: () => {
		let intentValue, cooldownTimer, playerX, playerY, playerStats, cursorX, cursorY

		const playerChunkIds = playerQuery.getChunks()

		const playerChunkId = playerChunkIds[0]
		// player is guarantied to be present.

		const shootingIntents = ecs.getComponentData(playerChunkId, shootingIntent)
		const cooldowns = ecs.getComponentData(playerChunkId, weaponCooldown)
		const positions = ecs.getComponentData(playerChunkId, position)
		intentValue = shootingIntents.shootingIntent[0]
		cooldownTimer = cooldowns.timer[0]
		playerX = positions.x[0]
		playerY = positions.y[0]
		playerStats = ecs.getComponentData(playerChunkId, playerWeaponStats)

		// Check for intent and if cooldown is ready.
		if (intentValue !== 1 || cooldownTimer > 0) {
			return
		}

		const cursorChunkIds = cursorQuery.getChunks()
		const cursorChunkId = cursorChunkIds[0]
		// cursor is guarantied to be present.

		const cursorPositions = ecs.getComponentData(cursorChunkId, position)
		cursorX = cursorPositions.x[0]
		cursorY = cursorPositions.y[0]

		const fireData = {
			playerId: playerId,
			playerX: playerX,
			playerY: playerY,
			cursorX: cursorX,
			cursorY: cursorY,
			baseProjectileSpeed: playerStats.speed[0],
			projectileRange: playerStats.range[0],
			projectileDamage: playerStats.damage[0],
			angle: 0,
			spawnX: 0,
			spawnY: 0,
		}

		// Calculate firing vector from player to the cursor.
		const fireDirX = fireData.cursorX - fireData.playerX
		const fireDirY = fireData.cursorY - fireData.playerY
		const fireLen = Math.sqrt(fireDirX * fireDirX + fireDirY * fireDirY)
		fireData.normFireX = fireLen > 0 ? fireDirX / fireLen : 0 // Default to no x-movement
		fireData.normFireY = fireLen > 0 ? fireDirY / fireLen : -1 // Default to firing "up" if cursor is on player

		// The angle of the aim direction.
		// We use atan2(y, x) to get the angle. However, in many 2D game engines,
		// the Y-axis points down, whereas the mathematical `atan2` function assumes Y points up.
		// This can cause rotations to feel "reversed" when aiming vertically.
		// By negating the Y component, we align the angle calculation with the visual coordinate system.
		const aimAngle = Math.atan2(-fireData.normFireY, fireData.normFireX)
		// The slash rotation should be perpendicular to the aim direction. We add 90 degrees (PI/2 radians).
		fireData.angle = aimAngle + Math.PI / 2

		fireData.spawnX = fireData.playerX + fireData.normFireX * PROJECTILE_SPAWN_OFFSET
		fireData.spawnY = fireData.playerY + fireData.normFireY * PROJECTILE_SPAWN_OFFSET

		fireData.finalSpeed = fireData.baseProjectileSpeed

		const availablePooledProjectile = findAvailableProjectile()

		if (availablePooledProjectile) {
			reuseProjectile(availablePooledProjectile, fireData)
		} else {
			createNewProjectile(fireData)
		}

		// Reset cooldown using direct writes for better performance and immediate effect.
		cooldowns.timer[0] = playerStats.fireRate[0]
		ecs.enableComponentById(playerId, weaponCooldown)
	},
})

function findAvailableProjectile() {
	const chunkIds = pooledProjectileQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const pooledCount = ecs.getIndicesFromMask(isPooledMaskId, chunkId, scratchBuffer)
		if (pooledCount > 0) {
			// Return the first one we find.
			const indexInChunk = scratchBuffer[0]
			return ecs.getEntities(chunkId)[indexInChunk]
		}
	}
	return null
}

function reuseProjectile(entityId, fireData) {
	const location = ecs.getEntityLocation(entityId, _tmpLocation)
	if (!location) return
	const { chunkId, indexInChunk } = location

	ecs.clearBit(isPooledMaskId, chunkId, indexInChunk)
	ecs.setBit(isActiveMaskId, chunkId, indexInChunk)

	ecs.getComponentData(chunkId, lifecycleState).state[indexInChunk] = LIFECYCLE.ACTIVE
	ecs.getComponentData(chunkId, visibility).isVisible[indexInChunk] = 1
	ecs.getComponentData(chunkId, distanceTraveled).value[indexInChunk] = 0
	ecs.getComponentData(chunkId, hitHistory).count[indexInChunk] = 0

	const owners = ecs.getComponentData(chunkId, owner)
	owners.entityId[indexInChunk] = fireData.playerId

	const positions = ecs.getComponentData(chunkId, position)
	positions.x[indexInChunk] = fireData.spawnX
	positions.y[indexInChunk] = fireData.spawnY

	const velocities = ecs.getComponentData(chunkId, velocity)
	velocities.x[indexInChunk] = fireData.normFireX * fireData.finalSpeed
	velocities.y[indexInChunk] = fireData.normFireY * fireData.finalSpeed

	ecs.getComponentData(chunkId, rotation).angle[indexInChunk] = fireData.angle
	ecs.getComponentData(chunkId, range).value[indexInChunk] = fireData.projectileRange
	ecs.getComponentData(chunkId, damage).value[indexInChunk] = fireData.projectileDamage

	ecs.markEntitiesDirtyById(entityId, [lifecycleState, visibility])
}

function createNewProjectile(fireData) {
	projectileMutators.owner.entityId[0] = fireData.playerId
	projectileMutators.position.x[0] = fireData.spawnX
	projectileMutators.position.y[0] = fireData.spawnY
	projectileMutators.velocity.x[0] = fireData.normFireX * fireData.finalSpeed
	projectileMutators.velocity.y[0] = fireData.normFireY * fireData.finalSpeed
	projectileMutators.rotation.angle[0] = fireData.angle
	projectileMutators.range.value[0] = fireData.projectileRange
	projectileMutators.damage.value[0] = fireData.projectileDamage

	ecs.createEntity(projectilePayload, 1)
}
