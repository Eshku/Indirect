/**
 * Centralized engine configuration.
 *
 * ESM module consumed by the client renderer. Values that depend on browser
 * APIs (e.g. `navigator.hardwareConcurrency`) are resolved at runtime in the
 * client; this file only holds the raw user preferences.
 *
 * The parallelism philosophy is "don't allocate X" — you specify how many CPU
 * cores to leave unreserved for the main thread / renderer / OS, and the worker
 * count is derived from that:
 *
 *   workerCount = Math.max(1, hardwareConcurrency - reservedThreads)
 */

export const engineConfig = {
	// CPU threads to leave unreserved for the main thread, renderer, OS,
	// or any other user-space use (e.g. physics, offloaded work).
	// Worker count = Math.max(1, hardwareConcurrency - reservedThreads).

	// Default 1.
	reservedThreads: 1,
	//! cap max to 16? (thundering herd might be an issue for 32+ cores)

	// Whether to emit console warnings for taskOrdering manifest entries that
	// reference tasks not yet registered (e.g. disabled test/benchmark systems).
	// Set to false to silence these warnings.

	// Default true
	warnOnMissingTaskOrdering: false,

	// Max jobs per frequency group (shared buffer size). Increase if you have many chunks.
	maxJobs: 16384,

	// Max total dependency edges across all jobs in a group.
	maxDependents: 65536,

	// How to handle accumulator overflow when logic takes longer than real time.
	//   'carry'   — Carry over excess accumulator to next frame (determinism preserved,
	//               sim recovers when machine is fast again). DEFAULT.
	//   'cap'     — Cap accumulator at MAX_ACCUMULATED_TIME (sim runs in slow motion,
	//               clock falls behind real time). Determinism sacrificed.
	//   'drop'    — Skip all logic steps when accumulator exceeds cap (drop frames),
	//               sim does not advance that frame at all. Determinism sacrificed.
	accumulatorOverflowMode: 'carry',

	// Maximum number of fixed-timestep logic steps executed per frame.
	// When exceeded, remaining steps are deferred to subsequent frames.
	// The accumulator is preserved, so simulation falls behind real time
	// if it cannot catch up, potentially resulting in sustained slow motion.
	// Set to Infinity for unlimited (not recommended).
	maxStepsPerFrame: 8,

	// Whether the engine keeps running when the tab/window is hidden (minimized,
	// backgrounded, or OS-level power save). When false, the scheduler pauses on
	// hide and zeroes the delta on show, preventing catch-up bursts after AFK.

	// Default true.
	runInBackground: true,
}
