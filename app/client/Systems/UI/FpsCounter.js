const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')

const { gameManager, layerManager } = engine.getManagers()

/**
 * FpsCounter — calculates and displays average Frames Per Second (FPS).
 *
 * --- How it Works ---
 * Measures time between rendered frames (`deltaTime`) and averages frame count over
 * a 1-second interval. It's common to see 59 FPS instead of a perfect 60, as
 * `requestAnimationFrame` (and vsync) can have minor timing delay.
 *
 */

let app = gameManager.getApp()
let displayContainer = null
let background = null
let fpsText = null
let frames = 0
let elapsedTime = 0 // For manual FPS calculation over 1 second

const FPS_TEXT_STYLE = {
	fontFamily: 'Arial',
	fontSize: 16,
	fill: 0xffffff,
	align: 'left',
}
const BACKGROUND_COLOR = 0x000000
const BACKGROUND_ALPHA = 0.5
const PADDING = 10 // Padding inside background
const MARGIN = 10 // Margin from screen edges

ecs.registerTask({
	name: 'FpsCounter Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		displayContainer = new PIXI.Container()
		// Use a scalable Sprite instead of a Graphics object for performance.
		background = new PIXI.Sprite(PIXI.Texture.WHITE)
		background.tint = BACKGROUND_COLOR
		background.alpha = BACKGROUND_ALPHA

		fpsText = new PIXI.Text('FPS: ...', FPS_TEXT_STYLE)
		fpsText.x = PADDING
		fpsText.y = PADDING

		displayContainer.addChild(background) // Background first, so it's behind text
		displayContainer.addChild(fpsText)

		const uiLayer = layerManager.getLayer('UI') // Get the UI layer

		uiLayer.addChild(displayContainer) // Add FPS counter to the UI layer

		// Initial layout update
		onResize()

		// Listen for window resize events to reposition the counter
		app.renderer.on('resize', onResize)
	},
})

ecs.registerTask({
	name: 'FpsCounter',
	frequency: 'pre-render',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		// Manual FPS calculation over 1-second intervals
		frames++
		elapsedTime += deltaTime // deltaTime is in seconds, representing total frame time

		if (elapsedTime >= 1.0) {
			const avgFps = Math.round(frames / elapsedTime)
			const newFpsText = `FPS: ${avgFps}`

			if (fpsText.text !== newFpsText) {
				fpsText.text = newFpsText
				// If the text has changed, the layout needs to be recalculated
				// to adjust the background size and keep it right-aligned.
				onResize()
			}
			frames = 0
			elapsedTime -= 1.0 // Carry over the remainder for a more accurate rolling average
		}
	},
})

function onResize() {
	const bgWidth = fpsText.width + PADDING * 2
	const bgHeight = fpsText.height + PADDING * 2

	// Simply scale the sprite. This is much cheaper than redrawing a Graphics object.
	background.width = bgWidth
	background.height = bgHeight

	displayContainer.x = app.screen.width - bgWidth - MARGIN
	displayContainer.y = MARGIN
}
