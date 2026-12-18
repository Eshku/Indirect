const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { gameManager, layerManager } = engine.getManagers()

// Define a single, simple visual style for the cursor.
const CURSOR_VISUALS = {
	size: 5,
	width: 2,
	color: 0x2080ff, // Standard blue
}

const { position, cursorTag, playerTag, cameraTag, zoom } = ecs.getComponentIDs()

/**
 * CursorSystem — creates, manages, and updates the cursor. Controls the cursor's
 * position and visual state.
 */

let cursorQuery = null
let playerQuery = null
let cameraQuery = null
let hardwarePosition = { x: 0, y: 0 }
let pixiApp = null
let renderer = null
let cursorLayer = null
let cursorGraphic = null
let cursorEntityId = 0n
let cursorChunkId = 0
let cursorIndexInChunk = 0

const _tmpLocation = { archetypeId: 0, chunkId: 0, indexInChunk: 0 }
let cursorPositionComponent = null
let playerId = 0n

ecs.registerTask({
	name: 'Cursor Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		cursorQuery = ecs.getQuery({ with: [cursorTag] })
		playerQuery = ecs.getQuery({ with: [playerTag, position] })
		cameraQuery = ecs.getQuery({ with: [cameraTag, position, zoom] })

		pixiApp = gameManager.getApp()
		renderer = pixiApp.renderer
		cursorLayer = layerManager.getLayer('CURSOR')

		if (!pixiApp || !cursorLayer) {
			throw new Error('CursorSystem: PIXI.Application instance and cursor layer are required.')
		}

		// Create a single graphics object for the cursor
		cursorGraphic = new PIXI.Graphics()
		cursorLayer.addChild(cursorGraphic)

		// Find the cursor entity that was instantiated from the prefab
		cursorEntityId = cursorQuery.getSingleEntity()

		// Get the cursor's location once. Since it's a singleton, its location is stable.
		// This allows for direct, immediate-mode writes to its component data.
		const location = ecs.getEntityLocation(cursorEntityId, _tmpLocation)

		cursorChunkId = location.chunkId
		cursorIndexInChunk = location.indexInChunk
		cursorPositionComponent = ecs.getComponentData(cursorChunkId, position)

		playerId = playerQuery.getSingleEntity()

		// Snap initial positions to the current hardware cursor position
		const pointer = renderer.events.pointer
		hardwarePosition.x = pointer.global.x
		hardwarePosition.y = pointer.global.y

		// Set initial state and show
		drawCursor()
		setScreenPosition(hardwarePosition.x, hardwarePosition.y)
		show()
	},
})

// Per-frame input task: update the cursor's screen + world position (low latency).
ecs.registerTask({
	name: 'Cursor',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		// Update hardware position from input
		const pointer = renderer.events.pointer
		hardwarePosition.x = pointer.global.x
		hardwarePosition.y = pointer.global.y

		const screenWidth = gameManager.getApp().screen.width
		const screenHeight = gameManager.getApp().screen.height

		// Set the cursor graphic's position to the hardware position.
		setScreenPosition(hardwarePosition.x, hardwarePosition.y)

		let playerX = 0
		let playerY = 0

		const playerChunkIds = playerQuery.getChunks()

		const playerChunkId = playerChunkIds[0]

		const playerPositions = ecs.getComponentData(playerChunkId, position)
		playerX = playerPositions.x[0]
		playerY = playerPositions.y[0]

		const cursorChunkIds = cursorQuery.getChunks()

		const cursorChunkId = cursorChunkIds[0]
		// Read camera zoom from ECS components (written by CameraSystem in pre-render).
		// Focus point is the player's true world position (Cartesian: Y+ = up on screen).
		let camFocusX = playerX
		let camFocusY = playerY
		let camZoom = 1

		const cameraChunkIds = cameraQuery.getChunks()
		if (cameraChunkIds.length > 0) {
			const camZoomData = ecs.getComponentData(cameraChunkIds[0], zoom)
			camZoom = camZoomData.value[0]
		}

		// Convert screen-space hardware position to world-space coordinates.
		// Inverse of the camera transform (screenY = screenHeight/2 - (worldY - focusY)*zoom),
		// matching SyncTransforms' negated-Y render convention (world Y+ = up on screen).
		// At zoom=1 this is identical to the original working math.
		const worldX = camFocusX + (hardwarePosition.x - screenWidth / 2) / camZoom
		const worldY = camFocusY + (screenHeight / 2 - hardwarePosition.y) / camZoom

		// Write the world position directly to the component's data array.
		// This is an immediate-mode write, making the new position instantly available
		// to other systems in the same frame (e.g., PlayerWeaponSystem).

		cursorPositionComponent.x[cursorIndexInChunk] = worldX
		cursorPositionComponent.y[cursorIndexInChunk] = worldY
	},
})

function setScreenPosition(x, y) {
	cursorGraphic.position.set(x, y)
}

function drawCursor() {
	cursorGraphic.clear()
	cursorGraphic.circle(0, 0, CURSOR_VISUALS.size).stroke({
		width: CURSOR_VISUALS.width,
		color: CURSOR_VISUALS.color,
	})
}

function show() {
	cursorGraphic.visible = true
}

function hide() {
	cursorGraphic.visible = false
}

