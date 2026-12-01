const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery } from '@core/systemAPI.js'

const { position, velocity, dependencyTestTag } = ecs.getComponentIDs()
const { dependencyC } = ecs.getKernelIDs()

/**
 * DependencySystemC — final link in the A -> B -> C control-flow dependency test.
 * Reads `velocity` (verifying it sees B's write of 456).
 * 
 * Ordering: B writes velocity and C reads velocity, so the resolver derives B -> C.
 * We also keep the explicit control-flow edge to B for clarity.
 */

// The query self-primes once DependencySystemA's init task creates the entities.
const query = getQuery({ with: [position, velocity, dependencyTestTag] })

// --- Partitioner: emits one kernel job per matching chunk each visuals tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'DependencySystemC Partition',
	frequency: 'pre-render',
	type: 'partitioner',
	reads: [dependencyTestTag],
	function: writer => {
		writer.scheduleQuery(query, KERNEL_TASK)
	},
})

// --- Parallel kernel: verifies B's value (456) ---
const KERNEL_TASK = ecs.registerTask({
	name: 'DependencySystemC Kernel',
	frequency: 'pre-render',
	type: 'kernel',
	kernel: dependencyC,
	reads: [velocity],
	context: {
		velocity,
	},
})
