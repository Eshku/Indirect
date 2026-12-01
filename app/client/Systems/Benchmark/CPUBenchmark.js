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

const { position, velocity, cpuTag } = ecs.getComponentIDs()
const { parallelCpu } = ecs.getKernelIDs()

const benchmarkConfig = {
	activeMode: 'singleThread', // Options: 'singleThread', 'parallel'
	//! Out of control regression on chrome v15 (v14.9 - v15) (electron v43)
	//! Not updating electron yet.
	singleThreadEntityCount: 2_000,
	parallelEntityCount: 12_000,
}

/**
 * CPUBenchmark  a purely CPU-bound benchmark runnable in single-threaded or
 * parallel mode. Performs many calculations per entity with minimal memory access,
 * testing raw CPU throughput and the parallel scheduler's overhead/scaling.
 */

const query = getQuery({ with: [position, velocity, cpuTag] })
let entityCount = 0
let creationPayload = null

ecs.registerTask({
	name: 'CPUBenchmark Init',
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
				position: { x: 0.1, y: 0.2 },
				velocity: { x: 0.3, y: 0.4 },
				cpuTag: {},
			},
			{ count: entityCount },
		)

		spawnEntities()
	},
})

// --- Single-threaded CPU work task (only in 'singleThread' mode) ---
if (benchmarkConfig.activeMode === 'singleThread') {
	ecs.registerTask({
		name: 'CPUBenchmark SingleThread',
		frequency: 'pre-render',
		type: 'main_thread',
		reads: [velocity],
		writes: [position],
		function: () => {
			const chunkIds = query.getChunks()
			for (let i = 0; i < chunkIds.length; i++) {
				const chunkId = chunkIds[i]
				const positions = getComponentData(chunkId, position)
				const velocities = getComponentData(chunkId, velocity)
				const chunkSize = getChunkSize(chunkId)

				for (let j = 0; j < chunkSize; j++) {
					// Read initial state once
					let x = positions.x[j]
					let y = velocities.y[j]

					// Perform a lot of computation.
					for (let k = 0; k < 50; k++) {
						const newX = Math.sin(x) * y - Math.cos(y) * x
						const newY = Math.cos(x) * y + Math.sin(y) * x
						x = newX
						y = newY
					}

					// Write the final result once
					positions.x[j] = x
				}
			}
		},
	})
}

// --- Parallel partitioner + kernel (only in 'parallel' mode) ---
if (benchmarkConfig.activeMode === 'parallel') {
	ecs.registerTask({
		name: 'CPUBenchmark Partition',
		frequency: 'pre-render',
		type: 'partitioner',
		reads: [cpuTag],
		function: writer => {
			writer.scheduleQuery(query, KERNEL_TASK)
		},
	})

	const KERNEL_TASK = ecs.registerTask({
		name: 'CPUBenchmark Kernel',
		frequency: 'pre-render',
		type: 'kernel',
		reads: [velocity],
		writes: [position],
		context: {
			position,
			velocity,
		},
		kernel: parallelCpu,
	})
}

function spawnEntities() {
	console.log(`CPUBenchmark (${benchmarkConfig.activeMode}): Spawning ${entityCount} entities...`)
	instantiate(creationPayload, entityCount)
	console.log(`CPUBenchmark (${benchmarkConfig.activeMode}): Finished queueing ${entityCount} entities for creation.`)
}
