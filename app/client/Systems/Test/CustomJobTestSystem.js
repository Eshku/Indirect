const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { customJob } = ecs.getKernelIDs()

const testConfig = {
	logVerbose: false, // Set to true for detailed step-by-step logs
}

// --- Define shared resources in the module scope for clarity ---
const requestBuffer = new Int32Array(new SharedArrayBuffer(4))
const resultBuffer = new Int32Array(new SharedArrayBuffer(4))

// Local counter — increments once per logic tick when this task executes.
// independent of global currentVersion which advances across ALL frequency groups.
let updateTick = 0
let processTick = 0

/**
 * CustomJobTestSystem — demonstrates and tests:
 * 1. Custom Jobs: a kernel job whose payload is not a chunkId (scheduleCustom).
 * 2. Dynamic Requests: using a SharedArrayBuffer to pass data from the main-thread
 *    update task to a parallel kernel job.
 */

// --- 1. EMIT (main-thread work): posts a "dynamic request" every 60 logic ticks ---
const EMIT_TASK = ecs.registerTask({
	name: 'CustomJobTest Emit',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion }) => {
		updateTick++
		// Every 60 local updates, post a new request.
		if (updateTick > 0 && updateTick % 60 === 0) {
			const value = Math.floor(Math.random() * 100) + 1
			if (testConfig.logVerbose) {
				console.log(
					`%c[CustomJobTestSystem] emit: Tick ${currentVersion} - Posting dynamic request #${value}`,
					'color: orange',
				)
			}
			Atomics.store(requestBuffer, 0, value)
		}
	},
})

// --- Partitioner: emits a single "listener" kernel job with a custom payload ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'CustomJobTest Partition',
	frequency: 'logic',
	type: 'partitioner',
	function: writer => {
		// Create a single "listener" kernel job with a custom payload.
		writer.scheduleCustom(KERNEL_TASK, 42) // Our custom payload
	},
})

// --- 2. KERNEL (parallel): processes the request, writes a result ---
const KERNEL_TASK = ecs.registerTask({
	name: 'CustomJobTest Kernel',
	frequency: 'logic',
	type: 'kernel',
	kernel: customJob,
	// This kernel needs access to the buffers via its context.
	context: {
		requestBuffer: requestBuffer,
		resultBuffer: resultBuffer,
		logVerbose: testConfig.logVerbose,
	},
})

// --- 3. CHECK (main-thread work): checks for a result after kernels complete ---
ecs.registerTask({
	name: 'CustomJobTest Check',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion }) => {
		// Reset the worker's log flag periodically if verbose logging is on.
		processTick++
		if (testConfig.logVerbose && processTick > 0 && processTick % 60 === 0) {
			self.hasRunCustomJobTest = false
		}

		const result = Atomics.load(resultBuffer, 0)

		// Always report the current result value so we can see the chain is working,
		// even when the kernel hasn't produced anything yet.
		if (testConfig.logVerbose) {
			console.log(
				`%c[CustomJobTestSystem] process: Tick ${currentVersion} - Result check -> ${result}`,
				'color: lightblue',
			)
		}

		if (result !== 0) {
			// A result has arrived. Verify it's valid.
			const originalRequest = result / 10

			if (result % 10 === 0) {
				console.log(
					`%c[CustomJobTestSystem] SUCCESS: Kernel processed a dynamic request. (Result: ${result}, Inferred Request: ${originalRequest})`,
					'color: lightgreen',
				)
			} else {
				console.error(`[CustomJobTestSystem] FAILED: Received an invalid result from kernel: ${result}.`)
			}

			// Clear the result after reading it.
			Atomics.store(resultBuffer, 0, 0)
		}
	},
})
