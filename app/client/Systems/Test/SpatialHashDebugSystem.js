const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { layerManager, physicsManager, entityManager } = engine.getManagers()
const { eventEmitter } = await import(`@core/Classes/EventEmitter.js`)
const { NODE_STRIDE_U64 } = await import(`@core/DataStructures/SpatialHashGrid.js`)
const { Easing } = await import(`@core/utils/easing.js`)

/**
 * SpatialHashDebugSystem — a debug system to visualize the state of the
 * SpatialHashGrid in real-time. It draws the grid lines and represents each entity
 * within a cell as a small colored square, verifying entities are correctly added.
 */

let playerTagId = 0
let enemyTagId = 0
let playerProjectileId = 0
let targetAlpha = 0.0 // 0.0 for hidden, 1.0 for visible
const animation = {
	progress: 1.0, // 0.0 (start) to 1.0 (end)
	duration: 0.4, // seconds
}
let container = null
let gridGraphics = null
let cellContainer = null
// Initialize the shared main-thread grid at module load (managers are ready by then).
let grid = engine.getSpatialHashGrid()

// Module-scope event listener (was the class-field arrow function).
const toggleListener = ({ isActive }) => {
	// Only toggle on the key press (isActive: true), not on release.
	if (isActive) {
		targetAlpha = targetAlpha === 0.0 ? 1.0 : 0.0
		// Restart the animation from the beginning on every toggle.
		animation.progress = 0.0
	}
}

ecs.registerTask({
	name: 'SpatialHashDebug Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		const { playerTag, enemyTag, playerProjectile } = ecs.getComponentIDs()

		playerTagId = playerTag
		enemyTagId = enemyTag
		playerProjectileId = playerProjectile

		targetAlpha = 0.0

		// Use a parent container to animate the alpha of all debug graphics at once.
		container = new PIXI.Container()
		container.alpha = 0.0

		// Use a standard Graphics object for the grid lines, which are few.
		gridGraphics = new PIXI.Graphics()

		// Use a highly optimized ParticleContainer for the cell highlights, which can be numerous.
		const maxCells = physicsManager.getSpatialHashGridSABs().config.MAX_NODES
		cellContainer = new PIXI.ParticleContainer({
			maxSize: maxCells,
			dynamicProperties: {
				// position is true by default, we don't need to set it.
				color: true, // This allows tint and alpha to be updated each frame.
			},
		})

		container.addChild(gridGraphics)
		container.addChild(cellContainer)

		// Get a read-only API instance for the grid, using the same shared buffers.
		grid = engine.getSpatialHashGrid()

		// Add the graphics to the main game container so it inherits camera transforms (like Y-axis inversion).
		const gameLayer = layerManager.getLayer('GAME')
		gameLayer.addChild(container)

		eventEmitter.on('Input ToggleSpatialHashDebug', toggleListener)
	},
})

ecs.registerTask({
	name: 'SpatialDebug',
	frequency: 'pre-render',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		// Animate the alpha value using a time-based progression and easing functions.
		if (animation.progress < 1.0) {
			animation.progress = Math.min(1.0, animation.progress + deltaTime / animation.duration)

			const t = animation.progress
			if (targetAlpha === 1.0) {
				// Fade In: Start fast, end slow.
				container.alpha = Easing.easeOutCubic(t)
			} else {
				// Fade Out: Start slow, end fast to avoid "lingering".
				container.alpha = 1.0 - Easing.easeInCubic(t)
			}
		}

		// If completely invisible, do no more work for this frame.
		if (container.alpha === 0.0) {
			return
		}

		// If visible, clear old drawings and hide sprites before redrawing.
		gridGraphics.clear()
		let activeParticleCount = 0

		const [originX, originY] = grid.gridOriginView
		const { gridWidth, gridHeight, cellSize, nodeNextIndexView, nodeEntityIdView } = grid

		// --- 1. Draw Grid Lines ---
		for (let y = 0; y <= gridHeight; y++) {
			const worldY = originY + y * cellSize
			gridGraphics.moveTo(originX, -worldY)
			gridGraphics.lineTo(originX + gridWidth * cellSize, -worldY)
		}
		for (let x = 0; x <= gridWidth; x++) {
			const worldX = originX + x * cellSize
			gridGraphics.moveTo(worldX, -originY)
			gridGraphics.lineTo(worldX, -(originY + gridHeight * cellSize))
		}
		// In PixiJS v8, it's idiomatic to define the path first, then apply the stroke.
		gridGraphics.stroke({ width: 1, color: 0x444444, alpha: 0.4 })

		// --- 2. Draw Cell Contents ---
		for (let y = 0; y < gridHeight; y++) {
			for (let x = 0; x < gridWidth; x++) {
				const cellIndex = y * gridWidth + x
				const headNodeIndex = grid.gridCellsView[cellIndex]

				// If the cell is not empty, draw a highlight over it.
				if (headNodeIndex !== -1) {
					const cellWorldX = originX + x * cellSize
					const cellWorldY = originY + y * cellSize

					// For simplicity, we'll color the cell based on the first entity found.
					const firstEntityId = nodeEntityIdView[headNodeIndex * NODE_STRIDE_U64]

					// This is a more performant, data-oriented way to check an entity's type.
					// We get the archetype ID and check for component presence without string lookups.
					const archetypeId = entityManager.getArchetypeForEntity(firstEntityId)

					let color = 0x808080 // Default grey for unknown
					let alpha = 0.2

					if (entityManager.archetypeHasComponent(archetypeId, playerTagId)) {
						color = 0x40ff40 // Bright Green
						alpha = 0.2
					} else if (entityManager.archetypeHasComponent(archetypeId, enemyTagId)) {
						color = 0xff0000 // red
						alpha = 0.2
					} else if (entityManager.archetypeHasComponent(archetypeId, playerProjectileId)) {
						color = 0x00ffff // Cyan
						alpha = 0.1
					}

					// Get a particle from the container's pool or create a new one if needed.
					let particle = cellContainer.particleChildren[activeParticleCount]
					if (!particle) {
						particle = new PIXI.Particle({ texture: PIXI.Texture.WHITE })
						cellContainer.addParticle(particle)
					}

					particle.tint = color
					particle.alpha = alpha
					particle.scaleX = cellSize / particle.texture.frame.width
					particle.scaleY = cellSize / particle.texture.frame.height
					particle.x = cellWorldX
					particle.y = -(cellWorldY + cellSize)
					activeParticleCount++
				}
			}
		}
		// After modifying the particleChildren array directly (by setting its length),
		// we must call update() to sync the changes with the underlying GPU buffers.
		cellContainer.particleChildren.length = activeParticleCount
		cellContainer.update()
	},
})
