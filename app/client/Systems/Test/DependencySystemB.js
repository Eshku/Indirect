const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery } from '@core/systemAPI.js'

const { position, velocity, dependencyTestTag } = ecs.getComponentIDs()
const { dependencyB } = ecs.getKernelIDs()

/**
 * DependencySystemB — middle link in the A -> B -> C control-flow dependency test.
 * Reads `velocity` (verifying it sees A's write of 123), then writes 456 for C.
 *
 * Ordering: A writes velocity (WAW/RAW) and B reads+writes velocity, so the resolver
 * derives A -> B. C reads velocity written by B, so B -> C. No explicit control-flow
 * needed here — B's order is determined by A (writes) and C (reads).
 */

// The query self-primes once DependencySystemA's init task creates the entities.
const query = getQuery({ with: [position, velocity, dependencyTestTag] })

// --- Partitioner: emits one kernel job per matching chunk each visuals tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'DependencySystemB Partition',
	frequency: 'pre-render',
	type: 'partitioner',
	reads: [dependencyTestTag],
	function: writer => {
		writer.scheduleQuery(query, KERNEL_TASK)
	},
})

// --- Parallel kernel: verifies A's value, then writes 456 for C ---
const KERNEL_TASK = ecs.registerTask({
	name: 'DependencySystemB Kernel',
	frequency: 'pre-render',
	type: 'kernel',
	kernel: dependencyB,
	reads: [velocity],
	writes: [velocity],
	context: {
		velocity,
	},
})
