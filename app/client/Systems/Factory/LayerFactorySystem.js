const { engine } = await import(`@client/Engine.js`)
const { ecs, layerManager, assetManager } = engine.getManagers()

import {
	getQuery,
	getDirty,
	getComponentData,
	createScratchBuffer,
} from '@core/systemAPI.js'
const { stringInterningTable } = await import(`@indirect/StringInterningTable.js`)

const { viewable, renderLayer } = ecs.getComponentIDs()

const UNINITIALIZED_REF = 0

/**
 * Ensures that entities with a Viewable sprite and a RenderLayer component are
 * correctly placed in their designated PIXI.Container (layer).
 * This system reacts to changes in both the Viewable component (when a sprite is created)
 * and the RenderLayer component (when an entity's layer is changed).
 */


let layerQuery = getQuery({
	with: [viewable, renderLayer],
	modified: [renderLayer],
})
let stringStorage = stringInterningTable.storage
let scratchBuffer = createScratchBuffer()

ecs.registerTask({
	name: 'LayerFactory',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [viewable, renderLayer],
	writes: [],
	function: () => {
		const changedChunkIds = layerQuery.getChunks()

		for (let i = 0; i < changedChunkIds.length; i++) {
			const chunkId = changedChunkIds[i]

			// Narrow-phase: Get the specific indices of entities whose `renderLayer` component was marked dirty.
			const dirtyCount = getDirty(chunkId, renderLayer, scratchBuffer)

			const viewableArrays = getComponentData(chunkId, viewable)
			const layerArrays = getComponentData(chunkId, renderLayer)

			// Iterate only over the entities that were actually marked as dirty.
			for (let j = 0; j < dirtyCount; j++) {
				const indexInChunk = scratchBuffer[j]

				const spriteRef = viewableArrays.spriteRef[indexInChunk]
				// The sprite is guaranteed to be initialized because this system runs after SpriteFactorySystem.
				const sprite = assetManager.getDisplayObjectByRef(spriteRef)

				const layerNameId = layerArrays.name[indexInChunk]
				const layerName = stringStorage[layerNameId]
				// The layer is guaranteed to exist because it's preloaded.
				//don't you dare add conditions everywhere again I swear, we WANT errors, not silent fails.
				const targetLayer = layerManager.getLayer(layerName)

				// avoid re-parenting an object that's already in the correct layer.
				if (sprite.parent !== targetLayer) {
					targetLayer.addChild(sprite)
				}
			}
		}
	},
})
