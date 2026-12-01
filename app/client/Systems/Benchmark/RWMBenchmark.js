const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	compile,
	instantiate,
	getComponentData,
	getChunkSize,
	markComponentDirty,
	destroyEntitiesInChunk,
} from '@core/systemAPI.js'

const { position, velocity, rwmTag } = ecs.getComponentIDs()

/**
 * RWMBenchmark — a Struct-of-Arrays read/write benchmark. Integrates position by
 * velocity each frame and marks the whole `position` component dirty.
 */

const query = getQuery({ with: [position, velocity, rwmTag] })
let entityCount = 0
let creationPayload = null

ecs.registerTask({
	name: 'RWMBenchmark Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		//2m+ stable
		entityCount = 3_000_000

		creationPayload = compile(
			{
				position: { x: 0, y: 0 },
				velocity: { x: 10, y: 10 },
				rwmTag: {},
			},
			{ count: entityCount },
		)

		spawnEntities()
	},
})

ecs.registerTask({
	name: 'RWMBenchmark',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [velocity],
	writes: [position],
	function: ({ deltaTime }) => {
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const positions = getComponentData(chunkId, position)
			const velocities = getComponentData(chunkId, velocity)
			const chunkSize = getChunkSize(chunkId)

			for (let j = 0; j < chunkSize; j++) {
				positions.x[j] += velocities.x[j] * deltaTime
				positions.y[j] += velocities.y[j] * deltaTime
			}

			// Since we modify every entity, mark the whole component type as dirty.
			markComponentDirty(chunkId, position)
		}
	},
})

function spawnEntities() {
	console.log(`RWMBenchmark (SoA): Spawning ${entityCount} entities...`)
	instantiate(creationPayload, entityCount)
	console.log(`RWMBenchmark (SoA): Finished queueing ${entityCount} entities for creation.`)
}
