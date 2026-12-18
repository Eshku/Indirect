const ecs = await import(`@core/ecs.js`)

const { position, velocity, rwmTag } = ecs.getComponentIDs()

/**
 * RWMBenchmark — a Struct-of-Arrays read/write benchmark. Integrates position by
 * velocity each frame and marks the whole `position` component dirty.
 */

const query = ecs.getQuery({ with: [position, velocity, rwmTag] })
let entityCount = 0
let creationPayload = null

ecs.registerTask({
	name: 'RWMBenchmark Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		//2m+ stable
		entityCount = 3_000_000

		creationPayload = ecs.compile(
			{
				position: { x: 0, y: 0 },
				velocity: { x: 10, y: 10 },
				rwmTag: {},
			},
			{ count: entityCount },
		)

		console.log(`RWMBenchmark (SoA): Spawning ${entityCount} entities...`)
		ecs.createEntity(creationPayload, entityCount)
		console.log(`RWMBenchmark (SoA): Finished queueing ${entityCount} entities for creation.`)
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
			const positions = ecs.getComponentData(chunkId, position)
			const velocities = ecs.getComponentData(chunkId, velocity)
			const chunkSize = ecs.getChunkSize(chunkId)

			for (let j = 0; j < chunkSize; j++) {
				positions.x[j] += velocities.x[j] * deltaTime
				positions.y[j] += velocities.y[j] * deltaTime
			}

			// Since we modify every entity, mark the whole component type as dirty.
			ecs.markComponentDirty(chunkId, position)
		}
	},
})
