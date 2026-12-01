const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

const { position, velocity } = ecs.getComponentIDs()
// Use camelCase for all ID lookups for consistency.
const { testKernel, loggingKernel } = ecs.getKernelIDs()

import { compile, instantiate, getQuery } from '@core/systemAPI.js'

// Module-level constants are the preferred way to define static context data.
const KERNEL_SPEED = 100

// --- Test State for Execution Order ---
// These are module-level so they can be referenced in the static context.
const executionLog = new Int32Array(new SharedArrayBuffer(4 * 5)) // 5 slots
const logIndex = new Int32Array(new SharedArrayBuffer(4))
Atomics.store(logIndex, 0, 0)

// Module-scope tick counter for per-frame cadence checks.
// currentVersion is not a reliable per-frame counter (does not increment by 1 each tick).
let logicTick = 0

/**
 * Verifies that
 * two kernels (a per-chunk `testKernel` + a single custom `loggingKernel`) both run
 * AFTER the `update` work task, and that the `process` finalizer runs last.
 *
 * Two kernels run in PARALLEL: `ResetLog -> (testKernel || loggingKernel) ->
 * VerifyOrder`. Their relative order in the execution log is non-deterministic;
 * test only requires both kernels to appear after `resetLog` and before
 * `VerifyOrder`.
 *
 */

const query = getQuery({ with: [position, velocity] })

ecs.registerTask({
	name: 'KernelArchitecture Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		const creationPayload = compile({
			position: { x: 100, y: 100 },
			velocity: { x: 1, y: 0 },
		})
		instantiate(creationPayload, 1)
	},
})

// --- 1. RESET LOG (main-thread work): resets log + burns ~2ms to exercise parallelism ---
const RESET_LOG_TASK = ecs.registerTask({
	name: 'KernelArchitecture ResetLog',
	frequency: 'logic',
	type: 'main_thread',
	function: frameContext => {
		logicTick++

		// Reset log periodically to see fresh results.
		if (logicTick > 0 && logicTick % 60 === 0) {
			Atomics.store(logIndex, 0, 0)
			executionLog.fill(0)
		}

		// --- Simulate a heavier workload to test parallelism ---
		// This busy-wait gives worker threads a chance to start their
		// `testKernel` job before this `resetLog` job finishes.
		const start = performance.now()
		while (performance.now() - start < 2) {
			// Burn CPU for ~2ms
		}

		const index = Atomics.add(logIndex, 0, 1)
		if (index < executionLog.length) {
			Atomics.store(executionLog, index, 1) // 1 for resetLog
		}
	},
})

// --- Partitioner: emits the per-chunk testKernel jobs + one custom loggingKernel job ---
// Partitioner registered before kernels to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'KernelArchitecture Partition',
	frequency: 'logic',
	type: 'partitioner',
	function: writer => {
		// Schedule a job for each chunk to be processed by the main kernel.
		writer.scheduleQuery(query, TEST_KERNEL_TASK)

		// Schedule a single custom job for the logging kernel.
		writer.scheduleCustom(LOGGING_KERNEL_TASK, 0) // Payload is unused
	},
})

// --- 2a. testKernel (parallel, per-chunk): logs "2" ---
const TEST_KERNEL_TASK = ecs.registerTask({
	name: 'KernelArchitecture Test Kernel',
	frequency: 'logic',
	type: 'kernel',
	kernel: testKernel,
	reads: [velocity],
	writes: [position],
	context: {
		speed: KERNEL_SPEED,
		position,
		velocity,
		executionLog,
		logIndex,
	},
})

// --- 2b. loggingKernel (parallel, single custom job): logs "3" ---
const LOGGING_KERNEL_TASK = ecs.registerTask({
	name: 'KernelArchitecture Logging Kernel',
	frequency: 'logic',
	type: 'kernel',
	reads: [],
	writes: [],
	context: {
		executionLog,
		logIndex,
	},
	kernel: loggingKernel,
})

// --- 3. VERIFY ORDER (main-thread work): verifies execution order ---
ecs.registerTask({
	name: 'KernelArchitecture VerifyOrder',
	frequency: 'logic',
	type: 'main_thread',
	function: frameContext => {
		// --- Verify Execution Order ---
		// Check on the frame after a reset to ensure we have a full log.
		if (logicTick > 0 && logicTick % 60 === 1) {
			const finalLogIndex = Atomics.load(logIndex, 0)
			const log = Array.from(executionLog).slice(0, finalLogIndex)

			// Map numeric codes to human-readable names for logging.
			const phaseNames = { 1: 'resetLog', 2: 'testKernel', 3: 'loggingKernel' }
			const namedLog = log.map(code => phaseNames[code] || `unknown(${code})`)

			const resetLogIdx = log.indexOf(1)
			const testKernelIdx = log.indexOf(2)
			const loggingKernelIdx = log.indexOf(3)

			let success = true
			let message = `Execution Order: [${namedLog.join(', ')}]`

			if (resetLogIdx === -1 || testKernelIdx === -1 || loggingKernelIdx === -1) {
				success = false
				message += ` | FAILED: Not all phases ran. Expected [resetLog, testKernel, loggingKernel] to be present.`
			} else if (loggingKernelIdx < resetLogIdx || testKernelIdx < resetLogIdx) {
				// This check is now the core of the test
				success = false
				message += ` | FAILED: A kernel ran before 'resetLog'. The explicit resetLog -> kernel ordering was not respected.`
			} else {
				message += ` | PASSED: All kernels ran after 'resetLog' as required by the explicit control-flow ordering.`
				message += ` (testKernel || loggingKernel run in parallel; relative log order is non-deterministic.)`
			}

			if (success) {
				console.log(`%c[KernelArchitecture] ${message}`, 'color: lightgreen')
			} else {
				console.error(`[KernelArchitecture] ${message}`)
			}
		}
	},
})
