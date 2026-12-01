const { engine } = await import(`@client/Engine.js`)
const { ecs, layerManager } = engine.getManagers()
const { eventEmitter } = await import(`@core/Classes/EventEmitter.js`)

import { getQuery, getComponentData } from '@core/systemAPI.js'
import { Easing } from '@core/utils/easing.js'

const { cursorTag, position, cameraTag, zoom } = ecs.getComponentIDs()

/**
 * DebugInspectionSystem — an in-game debugging tool that allows inspecting an
 * entity's component data by clicking on it while holding a modifier key.
 */

let grid = engine.getSpatialHashGrid()
let cursorQuery = null
let cameraQuery = null
let inspectionGraphic = null
let inspectionTimer = 0
const inspectionFadeDuration = 5 // seconds before the mark fades out
const baseInspectionRadiusScreen = 25 // desired screen-space radius in pixels
// A reusable query result object to avoid allocations.
const queryResult = {
	count: 0,
	capacity: 16, // We only need to find one or a few entities.
	entityIds: new BigUint64Array(16),
	chunkIds: new Uint16Array(16),
	entityIndices: new Uint16Array(16),
}

ecs.registerTask({
	name: 'DebugInspection Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		grid = engine.getSpatialHashGrid()

		cursorQuery = getQuery({ with: [cursorTag, position] })
		cameraQuery = getQuery({ with: [cameraTag, position, zoom] })

		eventEmitter.on('Input InspectEntity', inspectAtCursor)

		inspectionGraphic = new PIXI.Graphics()
		const gameContainer = layerManager.getLayer('gameContainer')
		gameContainer.addChild(inspectionGraphic)
		inspectionGraphic.visible = false
	},
})

ecs.registerTask({
	name: 'DebugInspection Fade',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		if (inspectionTimer > 0) {
			inspectionTimer -= deltaTime
			// Ease-in: fade starts slower, then speeds up as the timer runs out.
			const progress = inspectionTimer / inspectionFadeDuration
			inspectionGraphic.alpha = Easing.easeInQuad(progress)
			if (inspectionTimer <= 0) {
				inspectionGraphic.visible = false
				inspectionGraphic.alpha = 0
			}
		}
	},
})

/**
 * Draws the inspection circle mark at the given world position.
 * SyncTransforms renders world Y+ as screen up (view.y = -posY), so negate
 * the world Y here so the circle appears at the cursor's true screen location.
 */
function showMark(x, y, radius) {
	inspectionGraphic.clear()
	inspectionGraphic.circle(x, -y, radius).stroke({
		width: 2,
		color: 0x00d1b2,
	})
	inspectionGraphic.visible = true
	inspectionGraphic.alpha = 1
}

const inspectAtCursor = event => {
	if (!event.isActive) return

	const cursorChunkIds = cursorQuery.getChunks()

	const cursorPositions = getComponentData(cursorChunkIds[0], position)

	const cursorX = cursorPositions.x[0]
	const cursorY = cursorPositions.y[0]

	// Scale the world-space radius so the circle appears at a constant
	// screen size regardless of zoom (gameContainer is scaled by camera.zoom).
	let camZoom = 1
	const cameraChunkIds = cameraQuery.getChunks()
	if (cameraChunkIds.length > 0) {
		const camZoomData = getComponentData(cameraChunkIds[0], zoom)
		camZoom = camZoomData.value[0]
	}
	const inspectionRadiusWorld = baseInspectionRadiusScreen / camZoom

	grid.queryRadius(cursorX, cursorY, inspectionRadiusWorld, queryResult)

	inspectionGraphic.clear()
	// SyncTransforms renders world Y+ as screen up (view.y = -posY), so negate
	// the world Y here so the circle appears at the cursor's true screen location.
	inspectionGraphic.circle(cursorX, -cursorY, inspectionRadiusWorld).stroke({
		width: 2,
		color: 0x00d1b2,
	})

	// Show the mark and reset the fade timer so it stays visible briefly then fades out.
	showMark(cursorX, cursorY, inspectionRadiusWorld)
	inspectionTimer = inspectionFadeDuration

	console.log(
		`--- Inspecting %c${queryResult.count}%c entities at (${cursorX.toFixed(2)}, ${cursorY.toFixed(2)}) ---`,
		'color: #00d1b2; font-weight: bold;',
		'',
	)

	for (let i = 0; i < queryResult.count; i++) {
		console.log(ecs.viewEntity(queryResult.entityIds[i]))
	}
	console.log('------')
}
