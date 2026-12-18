/**
 * Centralized configuration for the task architecture.
 *
 * ### What this file is
 * A "system" is a **file** under `app/client/Systems/**` that contains one or more
 * **tasks** (registered via `ecs.registerTask`). This config lists which system
 * files are **active** and in what **base order**.
 *
 * ### Activation
 * Only files listed here are imported by the SystemManager. A file present on disk
 * but absent from this list is **never imported**, so its tasks never register and
 * never run. This keeps benchmarks/tests safely off unless explicitly enabled, and
 * lets you enable/disable whole features from this one file.
 *
 * ### Ordering
 * This list's order is the **base execution order**: files are imported top-to-bottom,
 * and within each file tasks register in source-declaration order. That combined
 * order (config order x source order) is the deterministic base order consumed by
 * the TaskDependencyResolver - it replaces fragile filesystem load order.
 *
 * This is **not** a hard-dependency mechanism. Hard ordering lives in the
 * `taskOrdering` manifest below this file; data-flow ordering (reads/writes) is
 * derived automatically. This list only breaks ties between otherwise-independent
 * tasks and decides which files load at all.
 *
 * ### Frequency
 * Frequency is **per-task** (declared in each task's registerTask call:
 * 'init' | 'logic' | 'pre-render' | 'render' | <number>). It is intentionally NOT
 * duplicated here - the group comments below are cosmetic DX only.
 *
 * ### Adding a system
 * Add its file name to this list (opt-in). Order matters for tie-breaking, so place
 * it thoughtfully. Within a file, order tasks by declaration order.
 */

const demoGameplaySystems = [
	'BackgroundSystem',

	// --- Input ---
	'CursorSystem',
	'PlayerInputSystem',

	// --- Logic ---
	'SpawnDirectorSystem',
	'SpawnAnimationSystem',
	'EnemyAISystem',
	'MovementSystem',
	'SpinningSystem',
	'ApplyVelocity',
	'SpatialHashingSystem',
	'CollisionDetectionSystem',
	'AreaOfEffectDamageSystem',
	'PlayerWeaponSystem',
	'DamageSystem',
	'HealthSystem',
	'LifetimeSystem',
	'ImmunityTimerSystem',
	'CooldownSystem',
	'ProjectileLifetimeSystem',
	'DeathAnimationSystem',
	'PoolingSystem',

	// --- Timed ---
	'OffscreenCleanupSystem',

	// --- Visuals ---
	'SpriteFactorySystem',
	'LayerFactorySystem',
	'HitFlashSystem',
	'ImmunityVisualSystem',
	'SyncTransforms',
	'CameraSystem',

	'EventChannelCleanupSystem',
]

export const systemSchedule = [
	// --- Initialization ---
	'UIInputSystem',

	demoGameplaySystems,

	// --- Render ---
	'RenderSystem',

	// --- Debug ---
	'PerformanceMonitor', // move both to post-render ?
	'FpsCounter', // move both to post-render ?

	'DebugInspectionSystem',
	'SpatialHashDebugSystem',

	// --- Benchmark ---
	/* 'CPUBenchmark', */
	/* 'MemoryBenchmark', */
	/* 'RWMBenchmark',  */
	/* 'EntityCommandBufferBenchmarkSystem', */

	// --- Test ---

	// concurrency

	/* 'ParallelismTestSystem', */
	/* 'DataIntegrityTestSystem', */
	/* 'ContextTestSystem', */
	/* 'CustomJobTestSystem', */
	/* 'KernelArchitecture', */

	/* 'DependencySystemA',
	'DependencySystemB',
	'DependencySystemC', */

	// --- CoreTests ---

	/* 'SchemaTestSystem', */
	/* 'PayloadCompilerTestSystem', */
	/* 'GenerationalEntityTestSystem', */
	/* 'EntityCommandBufferTestSystem', */
	/* 'EntityMaskManagerTestSystem', */
	/* 'EventChannelTestSystem', */
	/* 'QueryTestSystem',  */
	/* 'EcsCoreTestSystem', */

	// --- TickTests ---
	/* 'TimedSystemTest', */
	/* 'TimingWheelTestSystem', */

	/* 'ReactivityTestSystem', */

	/* 'ReactivityCrossGroupWriterSystem',
	'ReactivityCrossGroupReaderSystem', */

	/* 'ReactivityCrossGroupDeferredWriterSystem',
	'ReactivityCrossGroupDeferredReaderSystem', */

	/* 'ReactivityCrossGroupTimedReaderSystem', */
]

/**
 * Task ordering manifest: hard dependencies between tasks.
 *
 * Each entry is a chain of task names; adjacent pairs become hard edges:
 *   ['A', 'B', 'C']  means A runs before B, and B runs before C.
 *
 * Frequencies are NOT declared here — they stay on each task's `registerTask`
 * definition. The resolver looks up each task's frequency from the registry.
 * If two adjacent tasks in a chain belong to different frequency groups, the
 * edge is cross-group: a warning is emitted (harmless — the edge is not
 * enforced across groups; group ordering is guaranteed by the sequential loop
 * + barriers). This exposes developer mistakes.
 *
 * Invalid task names (not matching any registered `registerTask` name) emit a
 * warning and are skipped.
 *
 * Only declare edges where a hard ordering requirement actually exists.
 * Independent tasks remain parallel by default; do not serialize the whole group.
 *
 * Task names must match the `name` field passed to `ecs.registerTask()` exactly.
 * Duplicate names emit a warning and the first registration is kept (see TaskRegistry).
 */
export const taskOrdering = [
	// Logic group: spatial hashing -> collision detection -> damage -> health
	['SpatialHashing', 'CollisionDetection', 'Damage', 'Health'],

	// Pre-render group: factories before transforms
	['SpriteFactory', 'LayerFactory', 'SyncTransforms', 'Camera'],

	// --- Pre-render group: dependency test chain (loaded only when uncommented in systemSchedule) ---
	['DepAKernel', 'DepBKernel', 'DepCKernel'],

	// --- Logic group: DataIntegrityTest update -> kernel ---
	['IntegrityChurn', 'IntegrityKernel'],

	// --- Logic group: ContextTest emit -> kernel -> verify ---
	['ContextEmit', 'ContextKernel', 'ContextVerify'],

	// --- Logic group: CustomJobTest emit -> kernel -> process ---
	['CustomJobEmit', 'CustomJobKernel', 'CustomJobCheck'],

	// --- Logic group: KernelArchitecture update -> kernels (parallel) -> process ---
	['KernelResetLog', ['KernelTestKernel', 'KernelLogKernel'], 'KernelVerifyOrder'],

	// render group: performance monitor after render
	['Render', 'PerformanceMonitor'],
]
