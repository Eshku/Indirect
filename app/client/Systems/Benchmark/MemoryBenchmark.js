const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	getQuery,
	compile,
	instantiate,
	getComponentData,
	getChunkSize,
	destroyEntitiesInChunk,
} from '@core/systemAPI.js'

const { memoryComponent, memoryTag } = ecs.getComponentIDs()
const { parallelMemory } = ecs.getKernelIDs()

// It is expected for memory-bound work to perform worse then on single thread
// still useful to measure and investigate scheduler overhead.

const benchmarkConfig = {
	activeMode: 'singleThread', // Options: 'singleThread', 'parallel'
	singleThreadEntityCount: 12_000_000,
	parallelEntityCount: 12_000_000,
}

/**
 * MemoryBenchmark — a single-threaded, purely memory-bound benchmark. Iterates over
 * a large number of entities, performing a read then a write to the same component
 * data location, stressing memory bandwidth with minimal CPU computation. It does not
 * mark data dirty, isolating the test to just read/write overhead.
 */

const query = getQuery({ with: [memoryComponent, memoryTag] })
let entityCount = 0
let creationPayload = null

ecs.registerTask({
	name: 'MemoryBenchmark Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// Set entity count based on active mode
		entityCount =
			benchmarkConfig.activeMode === 'parallel'
				? benchmarkConfig.parallelEntityCount
				: benchmarkConfig.singleThreadEntityCount
		creationPayload = compile(
			{
				memoryComponent: { value: 1 },
				memoryTag: {},
			},
			{ count: entityCount },
		)
		spawnEntities()
	},
})

if (benchmarkConfig.activeMode === 'singleThread') {
	ecs.registerTask({
		name: 'MemoryBenchmark SingleThread',
		frequency: 'logic',
		type: 'main_thread',
		function: () => {
			const chunkIds = query.getChunks()
			for (let i = 0; i < chunkIds.length; i++) {
				const chunkId = chunkIds[i]
				const memoryComponents = getComponentData(chunkId, memoryComponent)
				const chunkSize = getChunkSize(chunkId)

				for (let j = 0; j < chunkSize; j++) {
					// Read and immediately write to the same location to test memory bandwidth.
					memoryComponents.value[j] = memoryComponents.value[j]
				}
				// do not mark anything as dirty.
			}
		},
		reads: [memoryComponent],
		writes: [memoryComponent],
	})
}

if (benchmarkConfig.activeMode === 'parallel') {
	ecs.registerTask({
		name: 'MemoryBenchmark Partition',
		frequency: 'logic',
		type: 'partitioner',
		reads: [memoryTag],
		function: writer => {
			writer.scheduleQuery(query, KERNEL_TASK)
		},
	})

	const KERNEL_TASK = ecs.registerTask({
		name: 'MemoryBenchmark Kernel',
		frequency: 'logic',
		type: 'kernel',
		reads: [memoryComponent],
		writes: [memoryComponent],
		context: {
			memoryComponent,
		},
		kernel: parallelMemory,
	})
}

function spawnEntities() {
	console.log(`MemoryBenchmark (${benchmarkConfig.activeMode}): Spawning ${entityCount} entities...`)
	instantiate(creationPayload, entityCount)
	console.log(
		`MemoryBenchmark (${benchmarkConfig.activeMode}): Finished queueing ${entityCount} entities for creation.`,
	)
}
