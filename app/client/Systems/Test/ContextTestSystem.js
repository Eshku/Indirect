const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { contextTest } = ecs.getKernelIDs()

const { contextTestTag } = ecs.getComponentIDs()

import { compile, instantiate, getQuery, destroyEntitiesInChunk } from '@core/systemAPI.js'

// --- Define shared resources in the module scope ---
const sharedState = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))

/**
 * ContextTestSystem — tests that properties passed via task context are correctly
 * shared between the main thread and worker threads, focusing on SharedArrayBuffer.
 *
 * Data flow (per logic tick):
 * 1. UPDATE (Main Thread work): writes 1 to the SharedArrayBuffer.
 * 2. KERNEL (Worker): reads the value, verifies it's 1, writes 2.
 * 3. PROCESS (Main Thread work): reads the value again, verifies it's 2.
 *
 */

let query = null
let creationPayload = null

ecs.registerTask({
	name: 'ContextTest Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		query = getQuery({ with: [contextTestTag] })

		creationPayload = compile({ contextTestTag: {} })

		// Create a single entity to ensure the schedule phase has a job to run.
		instantiate(creationPayload, 1)
		console.log('[ContextTestSystem] Initialized and created a test entity.')
	},
})

// --- 1. EMIT (main-thread work): writes 1 to the shared buffer ---
const EMIT_TASK = ecs.registerTask({
	name: 'ContextTest Emit',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion }) => {
		// This runs on the main thread before the kernel.
		const valueToWrite = 1
		Atomics.store(sharedState, 0, valueToWrite)
		console.log(
			`%c[ContextTestSystem] emit (version ${currentVersion}): Wrote value -> ${valueToWrite}`,
			'color: orange',
		)
	},
})

// --- Partitioner: emits one kernel job per matching chunk each logic tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'ContextTest Partition',
	frequency: 'logic',
	type: 'partitioner',
	reads: [contextTestTag],
	function: writer => {
		writer.scheduleQuery(query, KERNEL_TASK)
	},
})

// --- 2. KERNEL (parallel): reads 1, verifies, writes 2 ---
const KERNEL_TASK = ecs.registerTask({
	name: 'ContextTest Kernel',
	frequency: 'logic',
	type: 'kernel',
	kernel: contextTest,
	context: {
		sharedState: sharedState,
	},
})

// --- 3. VERIFY (main-thread work): reads 2 and verifies ---
ecs.registerTask({
	name: 'ContextTest Verify',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion }) => {
		// This runs on the main thread after all kernel jobs are complete.
		const valueToRead = 2
		const readValue = Atomics.load(sharedState, 0)

		if (readValue === valueToRead) {
			console.log(
				`%c[ContextTestSystem] process (version ${currentVersion}): Correctly read value -> ${readValue}`,
				'color: lightblue',
			)
		} else {
			console.error(
				`[ContextTestSystem] process (version ${currentVersion}): FAILED! Expected to read ${valueToRead}, but got ${readValue}.`,
			)
		}

		// Reset the flag for the next frame's test run.
		globalThis.hasRunScheduleTest = false
	},
})
