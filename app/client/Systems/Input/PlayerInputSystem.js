const { eventEmitter } = await import(`@core/Classes/EventEmitter.js`)

const { engine } = await import(`@client/Engine.js`)
const { ecs, uiManager } = engine.getManagers()

import { getQuery, getComponentData, getChunkSize } from '@core/systemAPI.js'

const { playerTag, movementIntent, shootingIntent } = ecs.getComponentIDs()

/**
 * PlayerInputSystem — handles all player inputs for continuous actions (movement,
 * firing). Acts as a bridge between abstract input events and the ECS world: it
 * translates raw input events into component-data changes on the player entity.
 */

let playerQuery = null
let playerId = 0n
const inputState = {
	moveLeft: false,
	moveRight: false,
	moveUp: false,
	moveDown: false,
	mainAttack: false,
}
let continuousActions = null
let continuousActionHandlers = null

ecs.registerTask({
	name: 'PlayerInput Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		playerQuery = getQuery({
			with: [playerTag, movementIntent, shootingIntent],
		})

		playerId = playerQuery.getSingleEntity()

		if (!playerId) console.error('PlayerInputSystem: Could not find player entity during initialization.')
		setupEventListeners()
	},
})

ecs.registerTask({
	name: 'PlayerInput',
	frequency: 'logic',
	type: 'main_thread',
	reads: [movementIntent],
	writes: [movementIntent, shootingIntent],
	function: ({ deltaTime }) => {
		if (!playerId) return

		const { moveLeft, moveRight, moveUp, moveDown, mainAttack } = inputState

		let intentX = 0
		if (moveLeft && !moveRight) intentX = -1
		else if (moveRight && !moveLeft) intentX = 1

		let intentY = 0
		if (moveUp && !moveDown) intentY = 1
		else if (moveDown && !moveUp) intentY = -1

		const length = Math.sqrt(intentX * intentX + intentY * intentY)
		if (length > 0) {
			intentX /= length
			intentY /= length
		}

		const mainAttackIntent = mainAttack ? 1 : 0

		const playerChunkIds = playerQuery.getChunks()
		for (let i = 0; i < playerChunkIds.length; i++) {
			const chunkId = playerChunkIds[i]
			const movementIntents = getComponentData(chunkId, movementIntent)
			const shootingIntents = getComponentData(chunkId, shootingIntent)

			const intentsX = movementIntents.desiredX
			const intentsY = movementIntents.desiredY
			const actionsIntent = shootingIntents.shootingIntent

			for (let j = 0; j < getChunkSize(chunkId); j++) {
				// Since this is a high-volatility system for a singleton, we can
				// perform an unconditional write to keep the loop branchless and simple.
				intentsX[j] = intentX
				intentsY[j] = intentY
				actionsIntent[j] = mainAttackIntent
			}
		}
	},
})

function setupEventListeners() {
	// Cache the handlers so they can be removed correctly in destroy().
	continuousActions = {
		Forward: 'moveUp',
		Backward: 'moveDown',
		Left: 'moveLeft',
		Right: 'moveRight',
		MainAttack: 'mainAttack',
	}

	continuousActionHandlers = {}
	for (const [action, stateKey] of Object.entries(continuousActions)) {
		const handler = event => {
			inputState[stateKey] = event.isActive
		}
		continuousActionHandlers[action] = handler
		eventEmitter.on(`Input ${action}`, handler)
	}
}
