// --- Shared Buffer Layout Constants ---
import { engineConfig } from '../../../engineConfig.js'

export const MAX_JOBS = engineConfig.maxJobs ?? 16384 // Max jobs per frame/group
export const MAX_DEPENDENTS = engineConfig.maxDependents ?? 65536 // Max total dependents across all jobs
export const MAX_THREADS = 16 // Max total threads (main + workers)

export const CACHE_LINE_SIZE = 64 // In bytes, for padding to avoid false sharing
export const JOB_STRIDE_IN_BYTES = CACHE_LINE_SIZE * 2 // 128 bytes
export const JOB_STRIDE_IN_U32 = JOB_STRIDE_IN_BYTES / 4 // 32

// --- Job Data Layout (within the 64-byte stride) ---
// --- "Cold" Data (written once, read by one thread at a time) ---
// This data is grouped at the beginning of the cache line.
export const JOB_AFFINITY_OFFSET = 0 // Determines which thread type can run the job.
export const JOB_PAYLOAD_OFFSET = 1 // Packed: jobType, chunkId
export const JOB_DEP_LIST_START_OFFSET = 2 // Start index in dependentsSAB
export const JOB_DEP_LIST_COUNT_OFFSET = 3 // Number of dependents in the list
export const JOB_TASK_ID_OFFSET = 4 // ID of the task this job belongs to (context + timing lookup).
export const JOB_KERNEL_ID_OFFSET = 5 // ID of the kernel to execute for KERNEL jobs.

// --- "Hot" Data (written frequently by many threads) ---.
// The dependency counter is the single "hot" field, as many threads may try to
// decrement it concurrently. By placing it on its own cache line within the
// 128-byte stride, we completely eliminate false sharing between the hot counter
// and the cold data of the same job, as well as between adjacent jobs.
export const JOB_DEP_COUNTER_OFFSET = 16 // 16 * 4 bytes = 64 byte offset

/**
 * Enum for the different types of jobs the scheduler can handle.
 * This describes WHAT the job does, independent of where it runs.
 */
export const JOB_TYPE = {
	MAIN: 0, // Main-thread job (from a 'main_thread' task). Runs a task function once per tick.
	KERNEL: 1, // Parallel kernel job. Can run on any thread (main or worker) via work-stealing.
}

/**
 * Enum for job affinity - WHERE a job is allowed to run.
 *
 * Named for thread placement (not "work"), because the main thread is itself a
 * participant in the work-stealing pool: it both owns MAIN_THREAD-only jobs AND
 * steals/executes ANY_THREAD (kernel) jobs. So "worker" would be misleading.
 */
export const JOB_AFFINITY = {
	ANY_THREAD: 0, // Can run on any thread - main or worker (kernel jobs).
	MAIN_THREAD: 1, // Must run on the main thread only (work-task jobs).
}

/**
 * Enum for accumulator overflow mode - what to do when accumulator exceeds
 * MAX_ACCUMULATED_TIME under sustained load.
 *
 * Resolved once at Scheduler construction from engineConfig string to avoid
 * per-frame string comparison in the hot path.
 */
export const ACCUMULATOR_OVERFLOW_MODE = {
	CARRY: 0, // Carry over excess accumulator (determinism preserved). Default.
	CAP: 1, // Cap accumulator at MAX_ACCUMULATED_TIME (slow motion).
	DROP: 2, // Skip logic steps when accumulator exceeds cap (drop frames).
}