// --- Task System Layout Constants ---

// Max number of statically registered tasks.
export const MAX_TASKS = 4096

/**
 * Enum for the fundamental kinds of tasks.
 * - MAIN_THREAD:  main-thread function task; runs once per frequency tick as a MAIN_THREAD-affinity job.
 * - PARTITIONER: main-thread job generator; emits kernel jobs via TaskWriter (does no game logic itself).
 * - KERNEL:      parallel work-stealing job executed across worker threads and the main thread.
 */
export const TASK_TYPE = {
	MAIN_THREAD: 0,
	PARTITIONER: 1,
	KERNEL: 2,
}

/**
 * Named frequency buckets. Numeric frequencies (timed) are stored separately in a Map.
 * INIT runs once before the main loop starts; the rest run per the loop's cadence.
 */
export const TASK_FREQUENCY = {
	INIT: 'init',
	LOGIC: 'logic',
	PRE_RENDER: 'pre-render',
	RENDER: 'render',
}
