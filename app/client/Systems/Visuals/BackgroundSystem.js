const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { gameManager, layerManager } = engine.getManagers()

/**
 * BackgroundSystem — procedurally generates a multi-layered tileable starfield texture
 * and displays it as a PIXI TilingSprite background.
 */

let app = null
let tilingSprite = null

ecs.registerTask({
	name: 'Background',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		app = gameManager.getApp()

		app.renderer.background.color = 0x0c0c1a // Fallback color

		// Define multiple layers for a depth effect.
		// The texture size is increased to 2048x2048 to make the repeating pattern
		// much less noticeable when zoomed out. The star counts are increased
		// proportionally to maintain the same visual density.
		const textureSize = 2048
		const densityMultiplier = (textureSize * textureSize) / (512 * 512)

		const starLayers = [
			// Dim, distant stars
			{ count: 200 * densityMultiplier, minRadius: 0.2, maxRadius: 0.7, minAlpha: 0.3, maxAlpha: 0.6 },
			// Mid-ground stars
			{ count: 100 * densityMultiplier, minRadius: 0.5, maxRadius: 1.1, minAlpha: 0.5, maxAlpha: 0.8 },
			// Bright, closer stars
			{ count: 50 * densityMultiplier, minRadius: 0.8, maxRadius: 1.5, minAlpha: 0.7, maxAlpha: 1.0 },
		]

		const starfieldTexture = createStarfieldTexture(app, textureSize, textureSize, starLayers)

		tilingSprite = new PIXI.TilingSprite({
			texture: starfieldTexture,
			width: app.screen.width,
			height: app.screen.height,
		})

		layerManager.getLayer('backgroundContainer').addChild(tilingSprite)

		// Store a reference for other systems (like CameraSystem) to use.
		layerManager.store('starfieldSprite', tilingSprite)

		// Handle resize events
		app.renderer.on('resize', onResize, app)
	},
})

/**
 * Resize handler — keeps the tiling sprite sized to the screen.
 * @param {number} width
 * @param {number} height
 */
function onResize(width, height) {
	tilingSprite.width = width
	tilingSprite.height = height
}

/**
 * Procedurally generates a multi-layered, tileable starfield texture for a more dynamic background.
 * @param {PIXI.Application} app - The Pixi application instance.
 * @param {number} width - The width of the texture.
 * @param {number} height - The height of the texture.
 * @param {object[]} layers - Configuration for each star layer.
 * @returns {PIXI.Texture} The generated texture.
 */
function createStarfieldTexture(app, width, height, layers) {
	const graphics = new PIXI.Graphics()

	// A dark blue/black for space
	graphics.rect(0, 0, width, height).fill(0x0c0c1a)

	// Generate stars for each layer
	for (const layer of layers) {
		for (let i = 0; i < layer.count; i++) {
			const x = Math.random() * width
			const y = Math.random() * height
			const radius = layer.minRadius + Math.random() * (layer.maxRadius - layer.minRadius)
			const alpha = layer.minAlpha + Math.random() * (layer.maxAlpha - layer.minAlpha)
			const color = Math.random() > 0.2 ? 0xffffff : 0xaaccff // Most are white, some are blueish

			graphics.circle(x, y, radius).fill({ color, alpha })
		}
	}

	return app.renderer.generateTexture(graphics)
}
