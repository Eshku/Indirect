const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { compile, instantiate, getQuery, destroyEntitiesInChunk } from '@core/systemAPI.js'

const { position, velocity, dependencyTestTag } = ecs.getComponentIDs()
const { dependencyA } = ecs.getKernelIDs()

/**
 * DependencySystemA — first link in the A -> B -> C control-flow dependency test.
 * Writes a known value (123) to `velocity` in parallel; DependencySystemB verifies
 * it read that value, and DependencySystemC verifies B's write.
 */

let query = null
let creationPayload = null

const INIT_TASK = ecs.registerTask({
	name: 'DependencySystemA Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		query = getQuery({ with: [position, velocity, dependencyTestTag] })

		creationPayload = compile(
			{
				position: { x: 0, y: 0 },
				velocity: { x: 0, y: 0 }, // Initial value is 0
				dependencyTestTag: {},
			},
			{ count: 1000 },
		)

		// This init runs once when the task is first loaded.
		// To make the test repeatable across hot-swaps, first destroy any entities
		// from a previous run before creating new ones.
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			destroyEntitiesInChunk(chunkIds[i])
		}

		// Create a batch of identical entities for the test.
		instantiate(creationPayload, 1000)
	},
})

// --- Partitioner: emits one kernel job per matching chunk each visuals tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'DependencySystemA Partition',
	frequency: 'pre-render',
	type: 'partitioner',
	reads: [dependencyTestTag],
	function: writer => {
		writer.scheduleQuery(query, KERNEL_TASK)
	},
})

// --- Parallel kernel: writes velocity.x = 123 for every entity ---
const KERNEL_TASK = ecs.registerTask({
	name: 'DependencySystemA Kernel',
	frequency: 'pre-render',
	type: 'kernel',
	kernel: dependencyA,
	writes: [velocity],
	context: {
		velocity,
	},
})
