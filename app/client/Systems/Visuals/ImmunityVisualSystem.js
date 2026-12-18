const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { assetManager } = engine.getManagers()

const { immunity, tint, visibility, playerTag, position, shieldTag } = ecs.getComponentIDs()

/**
 * Manages the visual representation of the player's invulnerability shield.
 * It reacts to the player's `invulnerability` component state to position
 * and fade the shield entity.
 *
 * This system ensures the shield entity's position matches the player's position
 * and controls its visibility (alpha) based on the invulnerability timer.
 * The long-term solution for positioning is a proper entity hierarchy system
 * (see Hierarchies.md), but this approach is a clean, data-driven intermediate.
 */



const playerQuery = ecs.getQuery({
	with: [playerTag, immunity, position],
})

// Query for the shield entity to write to its position and tint.
const shieldQuery = ecs.getQuery({
	with: [shieldTag, tint, position, visibility],
})

ecs.registerTask({
	name: 'ImmunityVisual',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [playerTag, immunity, position, visibility],
	writes: [tint, position, visibility],
	function: ({ deltaTime }) => {
		const playerChunkIds = playerQuery.getChunks()
		const shieldChunkIds = shieldQuery.getChunks()
		// This system assumes a single player and a single shield entity exist.
		if (playerChunkIds.length === 0 || shieldChunkIds.length === 0) return

		const playerChunkId = playerChunkIds[0]
		const shieldChunkId = shieldChunkIds[0]

		const isImmune = ecs.isComponentEnabled(playerChunkId, 0, immunity)

		const shieldPositions = ecs.getComponentData(shieldChunkId, position)
		const shieldTints = ecs.getComponentData(shieldChunkId, tint)
		const shieldVisibilities = ecs.getComponentData(shieldChunkId, visibility)

		let targetAlpha = 0.0
		let targetVisibility = 0

		if (isImmune) {
			const immunities = ecs.getComponentData(playerChunkId, immunity)
			const playerPositions = ecs.getComponentData(playerChunkId, position)

			// Sync shield position with player position.
			shieldPositions.x[0] = playerPositions.x[0]
			shieldPositions.y[0] = playerPositions.y[0]

			// Calculate alpha based on remaining immunity duration.
			targetAlpha = immunities.timer[0] / immunities.duration[0]
			targetVisibility = 1
		}

		shieldTints.a[0] = targetAlpha
		ecs.markEntityDirty(shieldChunkId, 0, tint)
		ecs.markComponentDirty(shieldChunkId, tint)

		shieldVisibilities.isVisible[0] = targetVisibility
		ecs.markEntityDirty(shieldChunkId, 0, visibility)
		ecs.markComponentDirty(shieldChunkId, visibility)
	},
})

