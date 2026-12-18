const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { layerManager, gameManager } = engine.getManagers()
import { payloadCompiler } from '@managers/SystemManager/PayloadCompiler.js'

const { playerTag, position, zoom, cameraTag } = ecs.getComponentIDs()

const { eventEmitter } = await import(`@core/Classes/EventEmitter.js`)

//! culling.

let playerQuery = null
let starfieldSprite = null
let camera = { x: 0, y: 0, zoom: 1.0 }
let zoomOutLimit = 0.4
let zoomInLimit = 1.0
let zoomSpeed = 0.1
let screenWidth = 0
let screenHeight = 0
let cameraChunkId = 0
let cameraIndexInChunk = 0
let cameraPositionComponent = null
let cameraZoomComponent = null

const _tmpLocation = { archetypeId: 0, chunkId: 0, indexInChunk: 0 }

ecs.registerTask({
	name: 'Camera Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		playerQuery = ecs.getQuery({
			with: [playerTag, position],
		})

		starfieldSprite = null

		camera = { x: 0, y: 0, zoom: 1.0 }

		// Zoom configuration.
		// A smaller zoom value means the camera is further out.
		// A larger zoom value means the camera is closer in.
		zoomOutLimit = 0.4 // Furthest the camera can be (e.g., 0.4x scale).
		zoomInLimit = 1.0 // Closest the camera can be (e.g., 1.0x scale).
		zoomSpeed = 0.1

		// Listen for zoom events from the InputManager.
		eventEmitter.on('InputZoom', onZoom)

		screenWidth = gameManager.getApp().screen.width
		screenHeight = gameManager.getApp().screen.height

		// Create the camera entity with position + zoom components so other
		// systems can read camera state via ECS queries instead of engine accessors.
		cameraChunkId = 0
		cameraIndexInChunk = 0
		cameraPositionComponent = null
		cameraZoomComponent = null

		const cameraPayload = payloadCompiler.compile({
			position: { x: 0, y: 0 },
			zoom: { value: 1.0 },
			cameraTag: {},
		})

		const cameraEntityId = ecs.instantiate(cameraPayload)

		const cameraLocation = ecs.getEntityLocation(cameraEntityId, _tmpLocation)
		cameraChunkId = cameraLocation.chunkId
		cameraIndexInChunk = cameraLocation.indexInChunk
		cameraPositionComponent = ecs.getComponentData(cameraChunkId, position)
		cameraZoomComponent = ecs.getComponentData(cameraChunkId, zoom)

		const playerChunkIds = playerQuery.getChunks()
		const playerChunkId = playerChunkIds[0]
		const positionArrays = ecs.getComponentData(playerChunkId, position)

		camera.x = positionArrays.x[0]
		camera.y = -positionArrays.y[0]

		const gameContainer = layerManager.getLayer('GAME')
		gameContainer.scale.set(camera.zoom)

		gameContainer.x = Math.round(screenWidth / 2 - camera.x * camera.zoom)
		gameContainer.y = Math.round(screenHeight / 2 - camera.y * camera.zoom)

		// Get a reference to the background sprite.
		starfieldSprite = layerManager.get('starfieldSprite')
	},
})

ecs.registerTask({
	name: 'Camera',
	frequency: 'pre-render',
	type: 'main_thread',
		reads: [playerTag, position],
		writes: [position, zoom],
	function: ({ deltaTime }) => {
		screenWidth = gameManager.getApp().screen.width
		screenHeight = gameManager.getApp().screen.height

		const playerChunkIds = playerQuery.getChunks()
		//player guarantied to exist
		const playerChunkId = playerChunkIds[0]
		const positionArrays = ecs.getComponentData(playerChunkId, position)

		camera.x = positionArrays.x[0]
		camera.y = -positionArrays.y[0]

		// Write camera state to the camera entity's ECS components so
		// other systems can read it via queries.
		cameraPositionComponent.x[cameraIndexInChunk] = camera.x
		cameraPositionComponent.y[cameraIndexInChunk] = camera.y
		cameraZoomComponent.value[cameraIndexInChunk] = camera.zoom

		if (starfieldSprite) {
			const zoom = camera.zoom

			starfieldSprite.tileScale.set(zoom)

			// This formula scales the background's movement to match the game container's movement.
			// It calculates the screen-space position of the camera's origin and uses that to
			// offset the texture, ensuring the background scrolls perfectly with the foreground.
			// This creates the effect of a distant, static starfield rather than a parallax effect.
			const tilePosX = screenWidth / 2 - camera.x * zoom
			const tilePosY = screenHeight / 2 - camera.y * zoom

			starfieldSprite.tilePosition.set(tilePosX, tilePosY)
		}

		const gameContainer = layerManager.getLayer('GAME')
		gameContainer.scale.set(camera.zoom)

		// Container's position is calculated to keep the camera's world point at the center of the screen, adjusted for zoom.
		gameContainer.x = Math.round(screenWidth / 2 - camera.x * camera.zoom)
		gameContainer.y = Math.round(screenHeight / 2 - camera.y * camera.zoom)
	},
})

const onZoom = ({ delta }) => {
	// A larger delta (e.g., from a fast scroll) should result in a larger zoom change.
	// We use a multiplier to make the zoom feel more responsive.
	// Positive delta is scroll down (zoom out), negative is scroll up (zoom in).
	const zoomFactor = 1 - (delta / 100) * zoomSpeed
	const newZoom = camera.zoom * zoomFactor
	camera.zoom = Math.max(zoomOutLimit, Math.min(zoomInLimit, newZoom))
}

