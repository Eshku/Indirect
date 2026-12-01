const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery, getComponentData, getMaskId, createScratchBuffer, getIndicesFromMask } from '@core/systemAPI.js'

const { playerTag, enemyTag, position, movementIntent, aiParameters, circleCollider } = ecs.getComponentIDs()

const { lifecycleState } = ecs.getComponentIDs()

/**
 * A high-performance AI task that creates a dynamic, non-clumping enemy swarm.
 *
 * --- GOALS & PHILOSOPHY ---
 * Manages thousands of enemies without a "super blob": a proactive, stateless,
 * branchless approach with no neighbor lookups or collision-based separation logic.
 * Each enemy's AI is independent, making it highly parallelizable.
 *
 * --- CORE ALGORITHM: ORBITING BIAS & WOBBLE ---
 * The "seek" vector is rotated by a per-entity orbit bias + a time-based sinusoidal
 * wobble, so the swarm feels organic. Deterministic variety comes from a single
 * `randomSeed` per entity (LCG-like).
 *
 * --- STOP DISTANCE ---
 * A `stopDistance` around the player branchlessly scales intent to zero, creating a
 * natural "ring of threat".
 */

let enemyQuery = getQuery({
	with: [enemyTag, position, movementIntent, aiParameters, lifecycleState],
})
let playerQuery = getQuery({
	with: [playerTag, position],
})
let isActiveMaskId = getMaskId('isActive')
let scratchBuffer = createScratchBuffer()
let stopDistance = 0

ecs.registerTask({
	name: 'EnemyAI Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// --- Calculate Stop Distance ---
		// We want enemies to stop at a certain distance from the player to prevent
		// them from clumping directly on top.
		const playerChunkIds = playerQuery.getChunks()
		const playerChunkId = playerChunkIds[0]
		const playerColliders = getComponentData(playerChunkId, circleCollider)
		const playerRadius = playerColliders.radius[0]

		// This stops at exact moment where enemies can still attack player - distance <= 32 for collision detection and stop distance.
		stopDistance = playerRadius * 2 // e.g., 16 * 2 = 32
	},
})

ecs.registerTask({
	name: 'EnemyAI',
	frequency: 'logic',
	type: 'main_thread',
	reads: [position, aiParameters],
	writes: [movementIntent],
	function: ({ frameCounter }) => {
		let playerX
		let playerY

		const playerChunkIds = playerQuery.getChunks()

		const playerChunkId = playerChunkIds[0]

		const playerPositions = getComponentData(playerChunkId, position)

		playerX = playerPositions.x[0]
		playerY = playerPositions.y[0]

		const enemyChunkIds = enemyQuery.getChunks()

		for (let i = 0; i < enemyChunkIds.length; i++) {
			const chunkId = enemyChunkIds[i]
			const enemyPositions = getComponentData(chunkId, position)
			const enemyIntents = getComponentData(chunkId, movementIntent)
			const enemyAIParams = getComponentData(chunkId, aiParameters)

			const activeCount = getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)
			for (let j = 0; j < activeCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const seekX = playerX - enemyPositions.x[indexInChunk]
				const seekY = playerY - enemyPositions.y[indexInChunk]

				const length = Math.sqrt(seekX * seekX + seekY * seekY)

				// This is a branchless way to get 0 if length is less than stop distance.
				const shouldMove = Number(length > stopDistance)

				// Add a small epsilon to length to prevent division by zero. It's possible for the player to move
				// on top of a stationary enemy, causing length to become zero.
				const invLength = 1 / (length + 1e-9)
				const normalizedSeekX = seekX * invLength
				const normalizedSeekY = seekY * invLength

				// --- Per-Entity Variation Generation ---
				// We use a single random seed, generated once at spawn time and stored in the aiParameters component.
				// This is much more performant than hashing every frame. We derive all needed variations from this
				// single seed by taking the fractional part of multiplications with arbitrary prime-like numbers.
				const seed = enemyAIParams.randomSeed[indexInChunk]

				// --- Pseudo-Random Number Generation ---
				// Derive 4 different pseudo-random numbers from the single seed.
				// This uses `x - Math.floor(x)` to get the fractional part, which is
				// significantly faster alternative to the floating-point modulo operator (`% 1.0`).
				const m1 = seed * 12.9898
				const m2 = seed * 78.233
				const m3 = seed * 34.437
				const m4 = seed * 55.123

				const dirSeed = m1 - Math.floor(m1)
				const angleSeed = m2 - Math.floor(m2)
				const freqSeed = m3 - Math.floor(m3)
				const strengthSeed = m4 - Math.floor(m4)

				const orbitDirection = dirSeed * 2 - 1 // Map to range [-1, 1]
				const freqMultiplier = 0.5 + freqSeed * 1.5
				const strengthMultiplier = 0.75 + strengthSeed * 0.5

				// Rotates the seek vector by a calculated angle,
				// allowing for bidirectional orbiting.
				// 1. Calculate the base orbit angle for this entity.
				const baseOrbitBias = enemyAIParams.orbitBias[indexInChunk]
				const orbitBias = baseOrbitBias * strengthMultiplier
				const baseOrbitAngle = orbitDirection * orbitBias // A signed angle in radians

				// 2. Calculate the time-based "wobble" angle.
				const baseWobbleFrequency = enemyAIParams.orbitWobbleFrequency[indexInChunk]
				// Using frameCounter makes the wobble visually smooth but ties it to the render rate,
				// making it non-deterministic with respect to game logic. `currentVersion` would be
				// deterministic but could appear jittery if logic ticks are skipped or caught up.
				const timePhase = frameCounter * baseWobbleFrequency * freqMultiplier * 0.01 // 0.01 is a tuning constant
				const orbitAngleSpread = enemyAIParams.orbitAngleSpread[indexInChunk]
				const wobbleAngle = Math.sin(timePhase + angleSeed * Math.PI * 2) * orbitAngleSpread

				// 3. Combine the base orbit and wobble into a final angle and rotate the seek vector.
				const finalAngle = baseOrbitAngle + wobbleAngle
				const cosFinal = Math.cos(finalAngle)
				const sinFinal = Math.sin(finalAngle)

				const rotatedX = normalizedSeekX * cosFinal - normalizedSeekY * sinFinal
				const rotatedY = normalizedSeekX * sinFinal + normalizedSeekY * cosFinal

				// The final intent is scaled by `shouldMove`. If the enemy is too close,
				// `shouldMove` is 0, and the intent becomes zero, stopping the enemy.
				enemyIntents.desiredX[indexInChunk] = rotatedX * shouldMove
				enemyIntents.desiredY[indexInChunk] = rotatedY * shouldMove
			}
		}
	},
})
