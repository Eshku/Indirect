const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { assetManager } = engine.getManagers()

const { viewable, position, rotation, scale, tint, visibility } = ecs.getComponentIDs()
const { playerProjectile } = ecs.getComponentIDs()

/**
 * Synchronizes the visual properties (position, rotation, scale) of a PIXI.Sprite
 * with the data from an entity's components. This system is highly optimized to
 * only update sprites when their corresponding component data has changed.
 */



const positionQuery = ecs.getQuery({
	with: [viewable, position],
	// Position is high-volatility.
})
const rotationQuery = ecs.getQuery({
	with: [viewable, rotation],
	// Rotation is high-volatility.
})
const scaleQuery = ecs.getQuery({
	with: [viewable, scale],
	modified: [scale], // Scale is low-volatility, changes are rare.
})
const tintQuery = ecs.getQuery({
	with: [viewable, tint],
	modified: [tint],
})
const visibilityQuery = ecs.getQuery({
	with: [viewable, visibility],
	// This query is intentionally NOT reactive on the broad-phase (`modified:`). We iterate all
	// matching chunks and use the narrow-phase `getDirty` check below. This is because a
	// reactive `modified:` query will not detect changes on entities that undergo a structural
	// change in the same frame, as the broad-phase dirty flag is not transferred to the new chunk.
})
let displayObjectStorage = assetManager.displayObjectStorage
let scratchBuffer = ecs.createScratchBuffer()

ecs.registerTask({
	name: 'SyncTransforms',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [viewable, position, rotation, scale, tint, visibility],
	writes: [],
	function: () => {
		// --- Position Sync ---
		const positionChunkIds = positionQuery.getChunks()
		for (let i = 0; i < positionChunkIds.length; i++) {
			const chunkId = positionChunkIds[i]
			const viewableRefs = ecs.getComponentData(chunkId, viewable).spriteRef
			const positionArrays = ecs.getComponentData(chunkId, position)

			const posX = positionArrays.x
			const posY = positionArrays.y
			const chunkSize = ecs.getChunkSize(chunkId)

			for (let indexInChunk = 0; indexInChunk < chunkSize; indexInChunk++) {
				const spriteRef = viewableRefs[indexInChunk]
				const view = displayObjectStorage[spriteRef]

				view.x = posX[indexInChunk]
				view.y = -posY[indexInChunk]
			}
		}

		// --- Rotation Sync ---
		const rotationChunkIds = rotationQuery.getChunks()
		for (let i = 0; i < rotationChunkIds.length; i++) {
			const chunkId = rotationChunkIds[i]
			const viewableRefs = ecs.getComponentData(chunkId, viewable).spriteRef
			const rotationArrays = ecs.getComponentData(chunkId, rotation)

			const angle = rotationArrays.angle
			const chunkSize = ecs.getChunkSize(chunkId)

			for (let indexInChunk = 0; indexInChunk < chunkSize; indexInChunk++) {
				const spriteRef = viewableRefs[indexInChunk]
				const view = displayObjectStorage[spriteRef]
				view.rotation = angle[indexInChunk]
			}
		}

		// --- Scale Sync ---
		// Scale is low-volatility, so we keep the reactive query and the narrow-phase check.
		const scaleChunkIds = scaleQuery.getChunks()
		for (let i = 0; i < scaleChunkIds.length; i++) {
			const chunkId = scaleChunkIds[i]
			const viewableRefs = ecs.getComponentData(chunkId, viewable).spriteRef
			const scaleArrays = ecs.getComponentData(chunkId, scale)

			const scaleX = scaleArrays.x
			const scaleY = scaleArrays.y

			// Get the indices of entities whose `scale` component has changed.
			const changedCount = ecs.getDirty(chunkId, scale, scratchBuffer)

			for (let j = 0; j < changedCount; j++) {
				const indexInChunk = scratchBuffer[j]
				const spriteRef = viewableRefs[indexInChunk]
				const view = displayObjectStorage[spriteRef]
				view.scale.set(scaleX[indexInChunk], scaleY[indexInChunk])
			}
		}

		// --- Tint Sync ---
		const tintChunkIds = tintQuery.getChunks()
		for (let i = 0; i < tintChunkIds.length; i++) {
			const chunkId = tintChunkIds[i]
			const viewableRefs = ecs.getComponentData(chunkId, viewable).spriteRef
			const tints = ecs.getComponentData(chunkId, tint)

			// Get the indices of entities whose `tint` component has changed.
			const changedCount = ecs.getDirty(chunkId, tint, scratchBuffer)
			for (let j = 0; j < changedCount; j++) {
				const indexInChunk = scratchBuffer[j]
				const spriteRef = viewableRefs[indexInChunk]
				const view = displayObjectStorage[spriteRef]

				const r = Math.floor(tints.r[indexInChunk] * 255)
				const g = Math.floor(tints.g[indexInChunk] * 255)
				const b = Math.floor(tints.b[indexInChunk] * 255)
				view.tint = (r << 16) | (g << 8) | b
				view.alpha = tints.a[indexInChunk]
			}
		}

		// --- Visibility Sync ---
		const visibilityChunkIds = visibilityQuery.getChunks()
		for (let i = 0; i < visibilityChunkIds.length; i++) {
			const chunkId = visibilityChunkIds[i]
			const viewableRefs = ecs.getComponentData(chunkId, viewable).spriteRef
			const visibilities = ecs.getComponentData(chunkId, visibility)

			// Use the narrow-phase check to find entities whose visibility has changed since the last visual frame.
			const changedCount = ecs.getDirty(chunkId, visibility, scratchBuffer)
			for (let j = 0; j < changedCount; j++) {
				const indexInChunk = scratchBuffer[j]
				const isVisible = !!visibilities.isVisible[indexInChunk]

				const spriteRef = viewableRefs[indexInChunk]
				const view = displayObjectStorage[spriteRef]
				view.visible = isVisible
			}
		}
	},
})

