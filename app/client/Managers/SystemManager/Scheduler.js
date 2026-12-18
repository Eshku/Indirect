const kernel = await import(`@core/kernel.js`)
const { entityStore, MAX_COMPONENTS, MAX_CHUNK_CAPACITY } = await import(`@managers/EntityManager/EntityManager.js`)
import { DIRTY_HISTORY_LENGTH } from '../ComponentManager/ComponentSchema.js'
import { TaskWriter } from './TaskWriter.js'
import { TASK_TYPE, MAX_TASKS } from './TaskLayout.js'
import { taskRegistry } from './TaskRegistry.js'
import { taskDependencyResolver } from './TaskDependencyResolver.js'
const { kernelRegistry } = await import(`@managers/SystemManager/KernelRegistry.js`)
const { MPSCQueue, MPSC_QUEUE_CAPACITY } = await import(`@core/Algorithms/MPSCQueue.js`)
const { WorkStealingDeque, NO_JOB_AVAILABLE, DEQUE_CAPACITY } = await import(`@core/Algorithms/WorkStealingDeque.js`)
const { engineConfig } = await import(`../../../engineConfig.js`)

import {
	MAX_JOBS,
	MAX_DEPENDENTS,
	CACHE_LINE_SIZE,
	JOB_STRIDE_IN_BYTES,
	JOB_STRIDE_IN_U32,
	JOB_AFFINITY_OFFSET,
	JOB_PAYLOAD_OFFSET,
	JOB_DEP_LIST_START_OFFSET,
	JOB_DEP_LIST_COUNT_OFFSET,
	JOB_TASK_ID_OFFSET,
	JOB_KERNEL_ID_OFFSET,
	JOB_DEP_COUNTER_OFFSET,
	JOB_TYPE,
	JOB_AFFINITY,
	ACCUMULATOR_OVERFLOW_MODE,
} from './JobLayout.js'

import {
	FRAME_STATE_TOTAL_JOBS_OFFSET,
	FRAME_STATE_COMPLETED_JOBS_OFFSET,
	FRAME_STATE_IDLE_THREADS_OFFSET,
	FRAME_STATE_BARRIER_COUNTER_OFFSET,
	FRAME_STATE_BARRIER_GENERATION_OFFSET,
	FRAME_STATE_SLEEP_GENERATION_OFFSET,
	FRAME_STATE_FRAME_GENERATION_OFFSET,
} from './FrameStateLayout.js'
import { executionContext } from '@core/ExecutionContext.js'

/**
 * --- ARCHITECTURAL NOTE on Private LIFO Buffers ---
 *
 * This scheduler intentionally does not implement a "private LIFO buffer" for each
 * thread, a pattern seen in some other job schedulers (e.g., Intel TBB)
 *
 *
 * Current archetechture sticks with "good enough" approach, prioritizing
 * simplicity (no juggling private => public storage, no publishing),
 * native self load-balancing (does not matter if initial load is balanced, all jobs are discoverable)
 * and cache locality - initial push does not have to be interleaved.
 * 
 * Careful with name collisions with Task Scheduling Web API, currently assigned to SystemManager class instance only.
 *
 */
export class Scheduler {
	constructor() {
		// --- Shared State (Initialized in init) ---
		this.ecs = null
		this.workerManager = null
		this.systemManager = null

		// --- Cached SAB views (allocation-free hot-path access) ---
		// The job-system SABs are allocated once in init() and never reallocated,
		// so their TypedArray views are created once and reused across every job
		// execution instead of allocating a fresh view wrapper on each call.
		this.jobsView = null
		this.dependentsView = null
		this.frameState = null

		// --- Frame Loop State
		// The Scheduler is now the sole owner of the frame loop: time management,
		// frequency-group orchestration, rendering, and command-buffer barriers.
		// The global version counter is incremented before each group execution.
		this.globalVersion = 0
		this.frameCounter = 0
		this.FIXED_TIMESTEP = 1 / 60
		this.MAX_ACCUMULATED_TIME = this.FIXED_TIMESTEP * 5
		this.accumulator = 0.0

		// Resolve accumulator overflow mode string to enum once at construction,
		// avoiding per-frame string comparison in the hot path.
		this.accumulatorOverflowMode = (() => {
			switch (engineConfig.accumulatorOverflowMode) {
				case 'cap':
					return ACCUMULATOR_OVERFLOW_MODE.CAP
				case 'drop':
					return ACCUMULATOR_OVERFLOW_MODE.DROP
				case 'carry':
				default:
					return ACCUMULATOR_OVERFLOW_MODE.CARRY
			}
		})()

		// Max logic steps per frame. Caps how many fixed-timestep logic steps
		// can execute in a single frame, regardless of accumulator size. This is
		// the hard spiral-of-death ceiling: even if the accumulator is huge (e.g.
		// after a long tab switch), we never run more than this many steps in one
		// frame.
		this.maxStepsPerFrame = engineConfig.maxStepsPerFrame

		this._animationFrameId = null
		this._lastTime = 0
		this._isRunning = false
		this.isPaused = false
		this.app = null
		this.renderer = null

		// --- Task-engine state ---
		this.taskWriter = null // Reusable TaskWriter for partitioner pre-passes.
		this.taskToJobIds = new Map() // Map<taskId, jobId[]> for the current group.
		this.reusableBatchBuffer = [] // Reusable buffer for _enqueueInitialJobs batch distribution (avoids .slice()).
		this.lastVersionByFreq = {} // Per-frequency lastProcessedVersion (reactivity).
		this.timedAccumulators = new Map() // Per-timed-frequency accumulator.

		// --- Reusable frame context (avoids per-group object allocation) ---
		this.frameContext = {
			deltaTime: 0,
			alpha: 0,
			currentVersion: 0,
			lastVersion: 0,
			frameCounter: 0,
		}

		this.sharedBuffers = {}
		this.mainThreadDeque = null
		this.mainThreadInbox = null
		this.inboxDrain = new Uint32Array(MPSC_QUEUE_CAPACITY) // Pre-allocated buffer for drained jobs.
		this.inboxDrainSize = 0 // Number of valid items in inboxDrain.
		this.inboxDrainIndex = 0 // Current read position in inboxDrain.
		this.allDeques = [] // Will hold all deque instances
		this.mainThreadScratchBuffer = null
		this.mainThreadKernelContext = null

		// --- Reusable Arrays to Reduce GC Pressure ---
		// These are used in hot paths to avoid allocating new arrays on every job.
		this.reusableUnlockedMTOJobs = []
		this.reusableUnlockedAnyJobs = []
		this.reusableStealBuffer = []

		// --- Per-Execution State (Reset in execute) ---
		// Pre-allocate job objects to avoid GC pressure during graph build.
		this.jobs = new Array(MAX_JOBS)
		for (let i = 0; i < MAX_JOBS; i++) {
			// All properties that will be used in the build phase are pre-created.
			this.jobs[i] = {
				dependentsHead: -1, // Index of the first node in the dependency linked list
				dependentsTail: -1, // Index of the last node for O(1) appends
				dependentsCount: 0,
				system: null,
				reads: null,
				writes: null,
			}
		}
		// A pre-allocated pool for our dependency linked-list nodes.
		this.dependencyNodePool = new Array(MAX_DEPENDENTS)
		for (let i = 0; i < MAX_DEPENDENTS; i++) {
			this.dependencyNodePool[i] = { dependentId: 0, next: -1 }
		}
		this.dependencyNodeCounter = 0

		// --- Pre-allocated buffers for allocation-free _topoSort ---
		// Task IDs are dense (1..nextTaskId-1), so we index directly by taskId.
		this.topoInDegree = new Uint32Array(MAX_TASKS)
		this.topoDependentsHead = new Int32Array(MAX_TASKS)
		for (let i = 0; i < MAX_TASKS; i++) {
			this.topoDependentsHead[i] = -1
		}
		this.topoDependentsNext = new Int32Array(MAX_DEPENDENTS)
		this.topoDependentsTo = new Int32Array(MAX_DEPENDENTS)
		this.topoQueue = new Int32Array(MAX_TASKS)
		this.topoEdgeCounter = 0
		this.topoQueueHead = 0
		this.topoQueueTail = 0
		this.topoOrder = new Int32Array(MAX_TASKS)

		this.jobCounter = 0
		this.maxJobCounterEver = 0
		this.perFrameContext = null
		this.nextDistributeThread = 1 // For round-robin distribution, starts at worker 1.
		this.hasParallelJobs = false // Per-execution flag

		// --- Per-frame task timing state ---
		// Keyed by numeric task ID -> { [JOB_TYPE.MAIN]: 0, [JOB_TYPE.KERNEL]: 0, total: 0 }.
		// Task IDs start at 1; ID 0 is reserved for the Entity Command Buffer sentinel.
		// Pre-allocated in initTaskTimings(); reset in place each frame
		this.taskTimings = {}
	}

	/**
	 * Increments and returns the global version counter.
	 * Used by immediate-mode (debug) operations to timestamp mutations outside
	 * the normal frame/group execution cycle.
	 * @returns {number} The incremented global version.
	 */
	generateImmediateVersion() {
		this.globalVersion++
		return this.globalVersion
	}

	async init(engine) {
		const { workerManager, systemManager, entityMaskManager } = engine.getManagers()
		this.workerManager = workerManager
		this.systemManager = systemManager
		this.entityMaskManager = entityMaskManager

		// --- Shared Memory Allocation ---
		// The Scheduler is the owner of all shared memory for the job system.
		this.sharedBuffers.frameStateSAB = new SharedArrayBuffer(8 * JOB_STRIDE_IN_BYTES) // Increased size for frame generation
		this.sharedBuffers.jobsSAB = new SharedArrayBuffer(MAX_JOBS * JOB_STRIDE_IN_BYTES)
		this.sharedBuffers.dependentsSAB = new SharedArrayBuffer(MAX_DEPENDENTS * 4)

		// Cache reusable TypedArray views over the (immutable) job-system SABs.
		this.jobsView = new Int32Array(this.sharedBuffers.jobsSAB)
		this.dependentsView = new Uint32Array(this.sharedBuffers.dependentsSAB)
		this.frameState = new BigInt64Array(this.sharedBuffers.frameStateSAB)

		// --- Main Thread Inbox (MPSC) Memory Allocation ---
		// Allocate enough space to put head, tail, and write_claim pointers on separate cache lines.
		const inboxStateSAB = new SharedArrayBuffer(3 * CACHE_LINE_SIZE)
		const inboxDataSAB = new SharedArrayBuffer(MPSC_QUEUE_CAPACITY * 4) // job IDs (Uint32)
		this.sharedBuffers.mainThreadInbox = { stateSAB: inboxStateSAB, dataSAB: inboxDataSAB }

		// --- Per-Thread Deque Memory Allocation ---
		this.sharedBuffers.dequeBuffers = []
		for (let i = 0; i < this.workerManager.totalThreads; i++) {
			// Allocate enough space to put head and tail on separate cache lines to prevent false sharing.
			const queueStatesSAB = new SharedArrayBuffer(2 * CACHE_LINE_SIZE) // 2 * 64 bytes
			const readyQueuesSAB = new SharedArrayBuffer(DEQUE_CAPACITY * 4) // job IDs (Uint32)
			this.sharedBuffers.dequeBuffers.push({ queueStatesSAB, readyQueuesSAB })

			this.allDeques[i] = new WorkStealingDeque({
				queueStatesSAB,
				readyQueuesSAB,
			})
		}

		// Register all shared buffers for worker initialization.
		this.workerManager.addInitialResource('frameStateSAB', this.sharedBuffers.frameStateSAB)
		this.workerManager.addInitialResource('jobsSAB', this.sharedBuffers.jobsSAB)
		this.workerManager.addInitialResource('dependentsSAB', this.sharedBuffers.dependentsSAB)
		this.workerManager.addInitialResource('mainThreadInbox', this.sharedBuffers.mainThreadInbox)
		this.workerManager.addInitialResource('dequeBuffers', this.sharedBuffers.dequeBuffers)

		// Create and initialize an instance of the parallel API for the main thread.
		// Make the parallel API globally available for kernels running on the main thread.
		kernel.init({ entityStore })
		self.kernel = kernel
		// The main thread's deque is the first one in the array.
		this.mainThreadDeque = this.allDeques[0]

		// The main thread is the single consumer of its inbox.
		this.mainThreadInbox = new MPSCQueue(this.sharedBuffers.mainThreadInbox)

		// Initialize the scratch buffer for the main thread.
		this.mainThreadScratchBuffer = new Uint32Array(MAX_CHUNK_CAPACITY)

		this.mainThreadKernelContext = {
			getScratchBuffer: () => this.mainThreadScratchBuffer,
		}

		this.app = engine.gameManager.getApp()
		this.renderer = this.app.renderer

		// The Scheduler owns a single reusable TaskWriter for partitioner pre-passes.
		this.taskWriter = new TaskWriter()

		// Now that all shared buffers have been allocated and registered above, we can
		// fully initialize the workers with all the data they need. This MUST remain the
		// last step so workers never start before the shared resources are registered.
		await this.workerManager.initializeWorkers(engine)

		// --- Visibility handling ---
		// When runInBackground is false, pause the scheduler when the tab/window is
		// hidden (minimized, backgrounded, or OS power save) and zero the delta on
		// show, preventing catch-up bursts after AFK.
		if (typeof document !== 'undefined') {
			this._handleVisibilityChange = () => this._onVisibilityChange()
			document.addEventListener('visibilitychange', this._handleVisibilityChange)
			// Initial check in case the page starts hidden.
			if (document.hidden) {
				this.pause()
			}
		}
	}

	/**
	 * Handles document visibility changes.
	 * @private
	 */
	_onVisibilityChange() {
		if (engineConfig.runInBackground) return
		if (document.hidden) {
			this.pause()
		} else {
			// Zero the delta so we don't catch up on missed frames after AFK.
			this._lastTime = performance.now()
			this.resume()
		}
	}

	/**
	 * Provides access to the shared buffers owned by the Scheduler.
	 * @returns {object} An object containing all the SharedArrayBuffers for the job system.
	 */
	getSharedBuffers() {
		return this.sharedBuffers
	}

	/**
	 * Records the execution time for a specific part of a task's logic.
	 * Called by _executeJob after each job completes and by _flushCommandBuffer.
	 * Timing objects are pre-allocated via initTaskTimings(), so this is zero-allocation.
	 * @param {number} taskId - The numeric task ID (0 = Entity Command Buffer sentinel).
	 * @param {number} jobType - JOB_TYPE.MAIN or JOB_TYPE.KERNEL.
	 * @param {number} duration - Execution time in milliseconds.
	 */
	recordTaskTiming(taskId, jobType, duration) {
		const timings = this.taskTimings[taskId]
		if (!timings) {
			console.warn(`[Scheduler] recordTaskTiming: unknown task ID ${taskId}.`)
			return
		}
		timings[jobType] += duration
		timings.total += duration
	}

	/**
	 * Returns the current per-frame task timing map.
	 * Keyed by numeric task ID -> { [JOB_TYPE.MAIN]: number, [JOB_TYPE.KERNEL]: number, total: number }.
	 * @returns {{ [taskId: number]: { main: number, kernel: number, total: number } }}
	 */
	getTaskTimings() {
		return this.taskTimings
	}

	/**
	 * Pre-allocates timing objects for all known task IDs plus the ECB sentinel (0).
	 * Called once after taskRegistry.finalize() so the per-frame record path is zero-allocation.
	 * @param {number} maxTaskId - The highest assigned task ID (taskRegistry.nextTaskId - 1).
	 */
	initTaskTimings(maxTaskId) {
		this.taskTimings[0] = { [JOB_TYPE.MAIN]: 0, [JOB_TYPE.KERNEL]: 0, total: 0 }
		for (let id = 1; id <= maxTaskId; id++) {
			this.taskTimings[id] = { [JOB_TYPE.MAIN]: 0, [JOB_TYPE.KERNEL]: 0, total: 0 }
		}
	}

	/**
	 * Resets all per-frame timing counters in place. Called once per frame at loop finalization.
	 * Reuses the pre-allocated timing objects.
	 */
	resetTaskTimings() {
		for (const taskIdStr in this.taskTimings) {
			const t = this.taskTimings[taskIdStr]
			t[JOB_TYPE.MAIN] = 0
			t[JOB_TYPE.KERNEL] = 0
			t.total = 0
		}
	}

	/**
	 * Starts the main frame loop.
	 * This loop manages a fixed timestep for gameplay logic and variable updates for other systems.
	 */
	start() {
		this.app.stop()

		this._lastTime = performance.now()
		this._boot()
	}

	/**
	 * Runs a single frequency group: primes reactivity versions, updates the shared
	 * execution context, and dispatches the group's tasks via executeGroup().
	 * @param {string|number} frequency
	 * @param {number} deltaTime
	 * @param {number} alpha
	 */
	async _runGroup(frequency, deltaTime, alpha) {
		const taskIds = taskRegistry.getTaskIdsForFrequency(frequency)
		if (taskIds.length === 0) return

		this.globalVersion++
		const groupRunVersion = this.globalVersion
		const frameContext = this.frameContext
		frameContext.deltaTime = deltaTime
		frameContext.alpha = alpha
		frameContext.currentVersion = groupRunVersion
		frameContext.lastVersion = this.lastVersionByFreq[frequency] || 0
		frameContext.frameCounter = this.frameCounter
		executionContext.update(frameContext)
		await this.executeGroup(frequency, frameContext, this.frameCounter)
		this.lastVersionByFreq[frequency] = groupRunVersion
	}

	/**
	 * One-time startup: runs INIT-frequency tasks through a dedicated, sequential,
	 * main-thread, awaitable pass, flushes structural changes, then starts the RAF loop.
	 */
	async _boot() {
		await this._runInitTasks()
		this._flushCommandBuffer()
		this._loop()
	}

	/**
	 * Runs INIT-frequency tasks through a dedicated, sequential, main-thread,
	 * awaitable pass. Init is user-defined one-time setup (asset preloads, async
	 * initialization), so — unlike per-frame groups routed through the parallel
	 * `executeGroup` job graph — it runs strictly on the main thread, in
	 * resolver-derived dependency order, and each task function may be async.
	 *
	 * This path is invoked ONCE, before the RAF loop, and allocates only a small
	 * one-time topological-sort structure. It never touches the synchronous
	 * parallel hot paths, which stay promise-free.
	 *
	 * FUTURE (deferred): init tasks currently run sequentially. If a need arises
	 * to parallelize independent init tasks, this is the place to fan them out —
	 * kept main-thread-only and sequential for now.
	 */
	async _runInitTasks() {
		const initTaskIds = taskRegistry.getTaskIdsForFrequency('init')
		if (initTaskIds.length === 0) return

		// Deterministic dependency order from the resolver's init DAG.
		const prereqs = taskDependencyResolver.getPrerequisitesForFrequency('init')
		const order = this._topoSort(initTaskIds, prereqs)

		// Prime reactivity/execution context once for the whole init pass.
		this.globalVersion++
		const runVersion = this.globalVersion
		const frameContext = this.frameContext
		frameContext.deltaTime = 0
		frameContext.alpha = 0
		frameContext.currentVersion = runVersion
		frameContext.lastVersion = this.lastVersionByFreq['init'] || 0
		frameContext.frameCounter = this.frameCounter
		executionContext.update(frameContext)

		for (let i = 0; i < order.length; i++) {
			const task = taskRegistry.getTask(order[i])
			if (!task || !task.function) continue
			await task.function(frameContext)
		}

		this.lastVersionByFreq['init'] = runVersion
	}

	/**
	 * Allocation-free Kahn's topological sort over a task prerequisite map.
	 * Uses pre-allocated flat arrays indexed by taskId instead of Maps/Sets.
	 * Returns task IDs in an order where every task follows its prerequisites.
	 * Ties are broken by ascending taskId (registration order) for determinism.
	 * Cycle detection is handled upstream by TaskDependencyResolver, so the graph is a DAG.
	 * @param {number[]} taskIds
	 * @param {Map<number, number[]>} prereqs - taskId -> prerequisite taskIds
	 * @returns {number[]}
	 * @private
	 */
	_topoSort(taskIds, prereqs) {
		// Reset only touched entries in pre-allocated buffers.
		for (let i = 0; i < taskIds.length; i++) {
			const id = taskIds[i]
			this.topoInDegree[id] = 0
			this.topoDependentsHead[id] = -1
		}

		// Build dependent linked lists and in-degree counts.
		this.topoEdgeCounter = 0
		for (let i = 0; i < taskIds.length; i++) {
			const id = taskIds[i]
			const prereqList = prereqs.get(id)
			if (!prereqList) continue
			this.topoInDegree[id] = prereqList.length
			for (let p = 0; p < prereqList.length; p++) {
				const prereqId = prereqList[p]
				const edgeIdx = this.topoEdgeCounter++
				this.topoDependentsTo[edgeIdx] = id
				this.topoDependentsNext[edgeIdx] = this.topoDependentsHead[prereqId]
				this.topoDependentsHead[prereqId] = edgeIdx
			}
		}

		// Initialize queue with zero in-degree tasks (sorted by taskId for determinism).
		this.topoQueueHead = 0
		this.topoQueueTail = 0
		for (let i = 0; i < taskIds.length; i++) {
			const id = taskIds[i]
			if (this.topoInDegree[id] === 0) {
				this.topoQueue[this.topoQueueTail++] = id
			}
		}

		// Kahn's algorithm.
		let orderLen = 0
		while (this.topoQueueHead < this.topoQueueTail) {
			const id = this.topoQueue[this.topoQueueHead++]
			this.topoOrder[orderLen++] = id
			let edgeIdx = this.topoDependentsHead[id]
			while (edgeIdx !== -1) {
				const dep = this.topoDependentsTo[edgeIdx]
				const d = this.topoInDegree[dep] - 1
				this.topoInDegree[dep] = d
				if (d === 0) {
					this.topoQueue[this.topoQueueTail++] = dep
				}
				edgeIdx = this.topoDependentsNext[edgeIdx]
			}
		}

		// tiny little alloc.
		return this.topoOrder.subarray(0, orderLen)
	}

	/**
	 * Pauses the frame loop. It will complete the current frame if one is in progress,
	 * but will not start a new one.
	 */
	pause() {
		this.isPaused = true
		console.log('[Scheduler] Paused.')
	}

	/**
	 * Resumes the frame loop if it was paused.
	 */
	resume() {
		if (!this.isPaused) return
		this.isPaused = false
		console.log('[Scheduler] Resumed.')
		// Reset time to avoid a large deltaTime spike after the pause.
		this._lastTime = performance.now()
		// Request a new animation frame to restart the loop.
		if (!this._animationFrameId) {
			this._loop()
		}
	}

	/**
	 * The core async frame loop, driven by requestAnimationFrame.
	 * @private
	 */
	// --- FRAME LIFECYCLE ---
	// The order of operations within this single `_loop` function defines the entire frame lifecycle.
	// Since we have disabled PIXI's internal ticker by calling `app.stop()`, we are in full
	// control of the render pipeline.
	//
	// The sequence is as follows:
	// 1. Calculate `rawDeltaTime`.
	// 2. Run `input` systems (e.g., for low-latency input like the cursor).
	// 3. Run `logic` systems in a loop for deterministic game logic (e.g., physics).
	// 4. Run any other dynamically timed system groups (e.g., for infrequent UI updates).
	// 5. Run `pre-render` systems for per-frame logic (e.g., camera, interpolation).
	// 6. Flush `entityCommandBuffer` to apply all structural ECS changes.
	// 7. **Render Phase**: Render task calls `renderer.render()` + PerformanceMonitor captures full-frame timing.
	// 8. Request the next animation frame.
	// The loop is defined as an arrow function class field to automatically bind `this`.
	// This avoids the need for `.bind(this)` in the constructor or creating a new
	// function on every frame for `requestAnimationFrame`, which is a performance anti-pattern.
	_loop = async () => {
		if (!this.systemManager) return // Loop has been destroyed
		if (this.isPaused) {
			// If paused, ensure any scheduled frame is cancelled.
			if (this._animationFrameId) {
				cancelAnimationFrame(this._animationFrameId)
				this._animationFrameId = null
			}
			return
		}

		const currentTime = performance.now()
		const rawDeltaTime = (currentTime - this._lastTime) / 1000.0
		this._lastTime = currentTime

		this.frameCounter++

		// --- 1. Logic Phase (Fixed Timestep) ---
		// This loop ensures deterministic updates for gameplay and physics.
		this.accumulator += Math.min(rawDeltaTime, this.MAX_ACCUMULATED_TIME)

		// --- Optional: handle accumulator overflow to prevent spiral-of-death ---
		// accumulatorOverflowMode (resolved once at construction):
		//   CARRY  (default) — Carry over excess accumulator. Determinism preserved.
		//   CAP          — Cap accumulator at MAX_ACCUMULATED_TIME (slow motion).
		//   DROP         — Skip logic steps when accumulator exceeds cap (drop frames).
		if (this.accumulatorOverflowMode === ACCUMULATOR_OVERFLOW_MODE.CAP) {
			this.accumulator = Math.min(this.accumulator, this.MAX_ACCUMULATED_TIME)
		} else if (this.accumulatorOverflowMode === ACCUMULATOR_OVERFLOW_MODE.DROP) {
			if (this.accumulator > this.MAX_ACCUMULATED_TIME) {
				this.accumulator = 0
			}
		}

		// Step counter for maxStepsPerFrame enforcement. Reset each frame.
		let stepsThisFrame = 0

		while (this.accumulator >= this.FIXED_TIMESTEP) {
			// Enforce max steps per frame to prevent spiral-of-death even with
			// large accumulator (e.g. after tab switch). This is the hard ceiling
			// independent of accumulator mode.
			if (stepsThisFrame >= this.maxStepsPerFrame) {
				this.accumulator = 0
				break
			}
			await this._runGroup('logic', this.FIXED_TIMESTEP, 0)

			// --- Flush after each logic step ---
			// Primary synchronization point for the ECS. It ensures that structural changes
			// made during a version are applied and visible to all systems running in the next version.
			// This is crucial for reactive systems and for maintaining
			// a consistent world state, especially when multiple logic ticks are processed in a single
			// frame during lag catch-up.
			this._flushCommandBuffer()

			this.accumulator -= this.FIXED_TIMESTEP
			stepsThisFrame++
		}

		// --- 2. Timed Tasks Phase (Variable Timestep) ---
		// Handles custom-timed frequencies (e.g., 10 FPS UI updates). Runs AFTER the
		// logic loop so timed tasks can react to the latest logic-group state changes.
		for (const [freq, taskIds] of taskRegistry.tasksByFrequency.timed) {
			if (taskIds.length === 0) continue
			let acc = this.timedAccumulators.get(freq) || 0
			acc += rawDeltaTime
			const interval = 1 / freq
			if (acc >= interval) {
				await this._runGroup(freq, acc, 0)
				acc -= interval
			}
			this.timedAccumulators.set(freq, acc)
		}

		// --- Pre-Render Sync Point ---
		// Critical synchronization point: flush so structural changes from input/logic/timed
		// groups are visible to the pre-render group in the same frame. (The logic loop has its
		// own per-tick flush; this covers input/timed commands and logic if the loop didn't run.)
		this._flushCommandBuffer()

		// --- 4. Pre-Render Phase (Variable Timestep with Interpolation) ---
		// Runs every frame for smooth rendering/interpolation, regardless of logic ticks.
		// ECS systems that prepare data for rendering (SyncTransforms, SpriteFactory, Camera, etc.)
		const alpha = Math.min(this.accumulator / this.FIXED_TIMESTEP, 1.0)
		await this._runGroup('pre-render', rawDeltaTime, alpha)

		// --- 5. Render Phase ---
		// Render task runs renderer.render() and records its own timing.
		// PerformanceMonitor runs after Render within this group to capture full-frame timing.
		await this._runGroup('render', rawDeltaTime, alpha)

		// --- 6. Post-Execution Frame Finalization ---

		// Reset per-frame timing data for the next frame.
		this.resetTaskTimings()

		this._animationFrameId = requestAnimationFrame(this._loop)
	}

	_flushCommandBuffer() {
		// A command buffer flush is an atomic event that advances the world state.
		// We increment the global version *before* flushing to get a new, unique version for these changes.
		this.globalVersion++
		const flushVersion = this.globalVersion
		const cbStartTime = performance.now()

		this.systemManager.commandBufferExecutor.flush(this.systemManager.entityCommandBuffer, flushVersion)
		const cbEndTime = performance.now()
		// Immediately after flushing, broadcast the structural changes to workers.
		// This ensures workers have the latest world state before any new jobs are scheduled.
		this.workerManager.broadcastDeltas()
		this.recordTaskTiming(0, JOB_TYPE.MAIN, cbEndTime - cbStartTime)
	}

	/**
	 * Destroys the frame loop and cleans up resources.
	 * Note: shared buffers are intentionally NOT freed here; the SystemManager still
	 * tears down registries afterwards. We only stop the loop and drop render refs.
	 */
	destroy() {
		if (this._animationFrameId) {
			cancelAnimationFrame(this._animationFrameId)
			this._animationFrameId = null
		}
		if (typeof document !== 'undefined' && this._handleVisibilityChange) {
			document.removeEventListener('visibilitychange', this._handleVisibilityChange)
		}
		this.app = null
		this.renderer = null
		this.systemManager = null
	}

	/**
	 * Executes one frequency group's systems for the current tick.
	 * Called internally by `_loop()` once per group (input/logic/timed/pre-render/render).
	 * It resets per-execution state, builds the job graph, serializes it to the
	 * shared buffers, enqueues ready jobs, signals workers (if parallel work
	 * exists), and returns a promise that resolves when all work is complete.
	 *
	 * @param {string|number} frequency - The frequency bucket to run (e.g. 'logic', or a timed number).
	 * @param {object} perFrameContext - The context object (deltaTime, etc.) for this execution.
	 * @param {number} frameId - A unique, incrementing ID for the current frame execution.
	 * @returns {Promise<void>} A promise that resolves when all jobs are complete.
	 */
	async executeGroup(frequency, perFrameContext, frameId) {
		// 1. Reset per-execution state.
		this._reset()
		this.perFrameContext = perFrameContext

		const jobsView = this.jobsView

		// 2. Pre-pass: partitioner tasks emit kernel jobs directly into the SAB.
		this.taskWriter.reset({ jobsView, jobCounter: 0 })
		const partitioners = taskRegistry.getPartitionersForFrequency(frequency)
		for (let p = 0; p < partitioners.length; p++) {
			const ptask = taskRegistry.getTask(partitioners[p])
			if (ptask && ptask.function) ptask.function(this.taskWriter, perFrameContext)
		}
		let jobCounter = this.taskWriter.jobCounter

		// 3. Build in-memory job records for the emitted kernel jobs (read back from
		//    the SAB), then create one MAIN job per work task in the group.
		this.taskToJobIds.clear()
		this.hasParallelJobs = false

		for (let jobId = 0; jobId < jobCounter; jobId++) {
			const off = jobId * JOB_STRIDE_IN_U32
			const taskId = jobsView[off + JOB_TASK_ID_OFFSET]
			const job = this.jobs[jobId]
			job.id = jobId
			job.taskId = taskId
			job.type = JOB_TYPE.KERNEL
			job.kernelId = jobsView[off + JOB_KERNEL_ID_OFFSET]
			job.payload = jobsView[off + JOB_PAYLOAD_OFFSET] & 0x00ffffff
			job.affinity = JOB_AFFINITY.ANY_THREAD
			job.dependencyCounter = 0
			job.system = null
			if (!this.taskToJobIds.has(taskId)) this.taskToJobIds.set(taskId, [])
			this.taskToJobIds.get(taskId).push(jobId)
			this.hasParallelJobs = true
		}

		const groupTaskIds = taskRegistry.getTaskIdsForFrequency(frequency)
		for (let t = 0; t < groupTaskIds.length; t++) {
			const task = taskRegistry.getTask(groupTaskIds[t])
			if (!task || task.type !== TASK_TYPE.MAIN_THREAD) continue
			const jobId = jobCounter++
			const job = this.jobs[jobId]
			job.id = jobId
			job.taskId = task.id
			job.type = JOB_TYPE.MAIN
			job.kernelId = 0
			job.payload = 0
			job.affinity = JOB_AFFINITY.MAIN_THREAD
			job.dependencyCounter = 0
			job.system = null
			if (!this.taskToJobIds.has(task.id)) this.taskToJobIds.set(task.id, [])
			this.taskToJobIds.get(task.id).push(jobId)
		}

		this.jobCounter = jobCounter
		if (jobCounter > this.maxJobCounterEver) {
			this.maxJobCounterEver = jobCounter
		}

		// 4. Apply the pre-computed task-level dependency edges to the jobs.
		const prereqs = taskDependencyResolver.getPrerequisitesForFrequency(frequency)
		for (const [taskId, prereqTaskIds] of prereqs) {
			const dependentJobIds = this.taskToJobIds.get(taskId)
			if (!dependentJobIds) continue
			for (let pi = 0; pi < prereqTaskIds.length; pi++) {
				const prereqJobIds = this.taskToJobIds.get(prereqTaskIds[pi])
				if (!prereqJobIds) continue
				for (let pj = 0; pj < prereqJobIds.length; pj++) {
					for (let dj = 0; dj < dependentJobIds.length; dj++) {
						this._addDependency(this.jobs[prereqJobIds[pj]], this.jobs[dependentJobIds[dj]])
					}
				}
			}
		}

		// 5. Serialize, enqueue ready jobs, signal workers if parallel, then run.
		this._writeGraphToSAB()
		this._enqueueInitialJobs()
		if (this.hasParallelJobs) {
			this._signalNewFrame()
		}

		return this._mainThreadWorkLoop(frameId)
	}

	/**
	 * Resets the scheduler's state for a new execution.
	 * @private
	 */
	_reset() {
		const limit = Math.max(this.maxJobCounterEver, this.jobCounter)
		for (let i = 0; i < limit; i++) {
			this.jobs[i].dependentsHead = -1
			this.jobs[i].dependentsTail = -1
			this.jobs[i].dependentsCount = 0
			this.jobs[i].taskId = 0
			this.jobs[i].type = 0
			this.jobs[i].kernelId = 0
			this.jobs[i].payload = 0
			this.jobs[i].affinity = 0
			this.jobs[i].dependencyCounter = 0
			this.jobs[i].system = null
		}
		this.jobCounter = 0
		this.dependencyNodeCounter = 0
		this.taskToJobIds.clear()
		this.perFrameContext = null
		this.inboxDrainSize = 0
		this.inboxDrainIndex = 0
		this.hasParallelJobs = false

		this.nextDistributeThread = 1 // Reset round-robin counter.
		// Reset per-frame atomic counters.
		const frameState = this.frameState
		Atomics.store(frameState, FRAME_STATE_COMPLETED_JOBS_OFFSET, 0n)
		Atomics.store(frameState, FRAME_STATE_IDLE_THREADS_OFFSET, 0n)
		Atomics.store(frameState, FRAME_STATE_BARRIER_COUNTER_OFFSET, 0n)
		// The sleep and frame generation counters are persistent and should not be reset per frame.

		// Reset all work-stealing deques by setting their head and tail pointers to 0.
		for (const deque of this.allDeques) {
			deque.reset()
		}

		// Reset the main thread inbox.
		this.mainThreadInbox.reset()
	}

	_signalNewFrame() {
		const frameState = this.frameState
		Atomics.add(frameState, FRAME_STATE_FRAME_GENERATION_OFFSET, 1n)
		Atomics.notify(frameState, FRAME_STATE_FRAME_GENERATION_OFFSET, Infinity)
	}

	/**
	 * Serializes the in-memory job graph into the shared buffers (`jobsSAB`, `dependentsSAB`)
	 * and updates the global frame state.
	 * @private
	 */
	_writeGraphToSAB() {
		const jobsView = this.jobsView
		const dependentsView = this.dependentsView
		const frameState = this.frameState

		let dependentsWriteIndex = 0

		for (let i = 0; i < this.jobCounter; i++) {
			const job = this.jobs[i]
			const jobOffset = job.id * JOB_STRIDE_IN_U32

			// For non-KERNEL jobs (MAIN), their data has not been written to the SAB yet.
			// The TaskWriter only handles KERNEL jobs. So we write MAIN jobs here.
			if (job.type !== JOB_TYPE.KERNEL) {
				const jobPayload = (job.type << 24) | (job.payload || 0)
				jobsView[jobOffset + JOB_AFFINITY_OFFSET] = job.affinity
				jobsView[jobOffset + JOB_PAYLOAD_OFFSET] = jobPayload
				jobsView[jobOffset + JOB_TASK_ID_OFFSET] = job.taskId
				jobsView[jobOffset + JOB_KERNEL_ID_OFFSET] = 0 // Sentinel for non-kernel jobs
			}

			// Now, write the data that is calculated *after* initial job creation:
			// the dependency list and the final dependency counter. This applies to ALL job types.

			// Write the job's dependents to the flat dependents list by traversing our linked list.
			const depListStart = dependentsWriteIndex
			let currentNodeIndex = job.dependentsHead
			while (currentNodeIndex !== -1) {
				const node = this.dependencyNodePool[currentNodeIndex]
				if (dependentsWriteIndex >= MAX_DEPENDENTS) {
					console.warn(
						`[Scheduler] Exceeded MAX_DEPENDENTS (${dependentsWriteIndex}/${MAX_DEPENDENTS}). Dropping remaining dependents.`,
					)
					break
				}
				dependentsView[dependentsWriteIndex++] = node.dependentId
				currentNodeIndex = node.next
			}

			// Write the dependency list pointers to the job struct.
			jobsView[jobOffset + JOB_DEP_LIST_START_OFFSET] = depListStart
			jobsView[jobOffset + JOB_DEP_LIST_COUNT_OFFSET] = job.dependentsCount

			// The dependency counter is the most frequently updated part during execution,
			// but it's calculated during graph build, so we write its final initial value here.
			jobsView[jobOffset + JOB_DEP_COUNTER_OFFSET] = job.dependencyCounter
		}

		// --- Final Step: Signal to workers that the graph is ready ---
		// Atomically store the total number of jobs. Workers poll this value.
		// A change from 0 to a non-zero value indicates a new frame has begun.
		Atomics.store(frameState, FRAME_STATE_TOTAL_JOBS_OFFSET, BigInt(this.jobCounter))
	}

	/**
	 * Finds all jobs with no dependencies and enqueues them into the appropriate
	 * thread's deque to kick off execution.
	 * @private
	 */
	_enqueueInitialJobs() {
		const jobsView = this.jobsView
		const readyAnyWorkerJobs = []

		// 1. Collect all ready jobs, routing Main-Thread-Only (MTO) jobs immediately.
		for (let jobId = 0; jobId < this.jobCounter; jobId++) {
			const jobOffset = jobId * JOB_STRIDE_IN_U32
			const dependencyCounter = jobsView[jobOffset + JOB_DEP_COUNTER_OFFSET]

			if (dependencyCounter === 0) {
				const affinity = jobsView[jobOffset + JOB_AFFINITY_OFFSET]
				if (affinity === JOB_AFFINITY.MAIN_THREAD) {
					this.mainThreadInbox.push(jobId)
				} else {
					readyAnyWorkerJobs.push(jobId)
				}
			}
		}

		// 2. Distribute parallel jobs in large, contiguous batches to preserve data locality.
		const workerCount = this.workerManager.totalThreads - 1
		if (workerCount > 0 && readyAnyWorkerJobs.length > 0) {
			const numJobs = readyAnyWorkerJobs.length
			const baseJobsPerWorker = Math.floor(numJobs / workerCount)
			const remainder = numJobs % workerCount
			let jobIndex = 0

			for (let i = 0; i < workerCount; i++) {
				const workerId = i + 1
				const jobsForThisWorker = baseJobsPerWorker + (i < remainder ? 1 : 0)

				if (jobsForThisWorker === 0) continue

				const start = jobIndex
				const end = start + jobsForThisWorker

				// Manual copy instead of .slice() to avoid allocating a new array per batch.
				// Might theoretically be less efficient than slice() due to V8 optimizations, but we want to avoid GC pressure.
				// impact should be negligible either way.
				const buffer = this.reusableBatchBuffer
				buffer.length = jobsForThisWorker
				for (let b = 0; b < jobsForThisWorker; b++) {
					buffer[b] = readyAnyWorkerJobs[start + b]
				}
				// This is a special, non-thread-safe push for the initial setup phase.
				this.allDeques[workerId].batchPush(buffer)
				jobIndex = end
			}
		}
	}

	/**
	 * The main thread's work-stealing loop. It processes its own jobs and
	 * steals from workers when idle.
	 * @param {number} frameId - The current frame ID for context.
	 * @returns {Promise<void>} Resolves when all jobs for this group are complete.
	 * @private
	 */
	async _mainThreadWorkLoop(frameId) {
		const frameState = this.frameState
		const totalJobs = Atomics.load(frameState, FRAME_STATE_TOTAL_JOBS_OFFSET)

		let completedJobs = Atomics.load(frameState, FRAME_STATE_COMPLETED_JOBS_OFFSET)

		while (completedJobs < totalJobs) {
			const jobId = this._findJobForMainThread()

			if (jobId !== -1) {
				this._executeJob(jobId, 0, frameId)
			} else {
				// No job found. Go to sleep until woken up by another thread.
				await this._goToSleep(frameId)
			}
			completedJobs = Atomics.load(frameState, FRAME_STATE_COMPLETED_JOBS_OFFSET)
		}

		// If there were no parallel jobs, no workers were activated, so we can skip the barrier.
		if (this.hasParallelJobs) {
			// --- End-of-Frame Barrier ---
			// All jobs for this group are complete. The main thread must now participate
			// in a barrier to ensure all workers have also finished their loops before proceeding.
			const totalThreads = this.workerManager.totalThreads
			const counterOffset = FRAME_STATE_BARRIER_COUNTER_OFFSET
			const generationOffset = FRAME_STATE_BARRIER_GENERATION_OFFSET

			// 1. Capture the current barrier generation.
			const myGeneration = Atomics.load(frameState, generationOffset)

			// 2. Atomically increment the counter of threads at the barrier.
			const count = Atomics.add(frameState, counterOffset, 1n) + 1n

			if (count === BigInt(totalThreads)) {
				// 3a. I am the LAST thread. Reset the counter for the next frame.
				Atomics.store(frameState, counterOffset, 0n)
				// 3b. Increment the generation to release the waiting threads.
				Atomics.add(frameState, generationOffset, 1n)
				// 3c. Notify all waiting threads that the generation has changed.
				Atomics.notify(frameState, generationOffset, totalThreads - 1)
			} else {
				// 4. I am NOT the last thread. Wait for the generation to change.
				// The wait is in a loop to handle spurious wakeups.
				while (Atomics.load(frameState, generationOffset) === myGeneration) {
					await Atomics.waitAsync(frameState, generationOffset, myGeneration).value
				}
			}
		}
	}

	/**
	 * Finds a job for the given thread to execute.
	 * It first tries to pop from the thread's own deque, then attempts to steal.
	 * @param {number} threadId - The ID of the thread looking for work.
	 * @param {boolean} [enableLogging=false] - If true, logs the process for this thread.
	 * @returns {number} The ID of the found job, or -1 if no job is available.
	 * @private
	 */
	_findJobForMainThread() {
		// Priority 1: Drain and process the MPSC Inbox from workers.
		// We process jobs from a pre-allocated typed array to avoid GC pressure.
		if (this.inboxDrainIndex >= this.inboxDrainSize) {
			// If we've processed all drained jobs, drain the queue again.
			this.inboxDrainSize = this.mainThreadInbox.drain(this.inboxDrain)
			this.inboxDrainIndex = 0
		}

		if (this.inboxDrainIndex < this.inboxDrainSize) {
			// Process the next job from our typed array buffer.
			const jobFromInbox = this.inboxDrain[this.inboxDrainIndex++]
			return jobFromInbox
		}

		// Priority 2: Pop from local deque (LIFO). This is the fastest path for self-generated work.
		const localJob = this.mainThreadDeque.pop()
		if (localJob !== NO_JOB_AVAILABLE) {
			return localJob
		}

		// Priority 3: Steal from workers if we are idle.
		// Only attempt to steal if there are parallel jobs in the system.
		const totalThreads = this.workerManager.totalThreads
		if (!this.hasParallelJobs || totalThreads <= 1) return NO_JOB_AVAILABLE

		// --- Ring Neighbor-First Stealing Strategy ---
		// The main thread (ID 0) will attempt to steal from workers in a fixed ring order: 1, 2, 3, ... N-1.
		const workerCount = totalThreads - 1

		for (let i = 0; i < workerCount; i++) {
			// The victim ID cycles from 1 to workerCount.
			const victimId = (i % workerCount) + 1

			// Use the pre-cached deque instance for the victim worker thread.
			const victimDeque = this.allDeques[victimId]
			this.reusableStealBuffer.length = 0
			if (victimDeque.stealHalf(this.mainThreadDeque, this.reusableStealBuffer)) {
				// Steal was successful. Jobs are now in our local deque.
				// Pop one to execute immediately. This is guaranteed to succeed
				// unless another thread stole from us in the tiny window since
				// the steal completed, which is extremely unlikely but possible.
				const job = this.mainThreadDeque.pop()
				if (job !== NO_JOB_AVAILABLE) {
					return job
				}
				// If pop failed, just continue the loop to try another victim.
			}
		}

		return NO_JOB_AVAILABLE // No work found to steal.
	}

	/**
	 * Puts the main thread to sleep when it is idle, waiting for new work.
	 * @private
	 */
	async _goToSleep(frameId) {
		const frameState = this.frameState
		const idleOffset = FRAME_STATE_IDLE_THREADS_OFFSET
		const generationOffset = FRAME_STATE_SLEEP_GENERATION_OFFSET

		// Capture the sleep generation *before* the final check for work.
		// This is critical to closing a race condition where a wakeup signal could be
		// missed between the final check and the call to Atomics.wait.
		const myGeneration = Atomics.load(frameState, generationOffset)

		// Increment the idle counter to signal our intent to sleep.
		Atomics.add(frameState, idleOffset, 1n)

		// --- Last check for work OR completion before sleeping ---
		// This is crucial to prevent a "lost wakeup" race condition.

		// Check 1: Is the frame already done?
		const totalJobs = Atomics.load(frameState, FRAME_STATE_TOTAL_JOBS_OFFSET)
		const completedJobs = Atomics.load(frameState, FRAME_STATE_COMPLETED_JOBS_OFFSET)
		if (completedJobs >= totalJobs) {
			// The frame finished while we were preparing to sleep. Abort sleep and go to the barrier.
			Atomics.sub(frameState, idleOffset, 1n) // We are not idle anymore.
			return // This will cause the main work loop to terminate and proceed to the barrier.
		}

		// Check 2: Did a new job appear?
		const finalCheckJobId = this._findJobForMainThread()
		if (finalCheckJobId !== NO_JOB_AVAILABLE) {
			// A job appeared! Decrement the idle counter and execute the job instead of sleeping.
			// We are no longer idle, so decrement the counter and execute the job.
			// This is a normal race-avoidance path, so no log is needed.
			Atomics.sub(frameState, idleOffset, 1n)
			this._executeJob(finalCheckJobId, 0, frameId)
			return
		}

		// Go to sleep, waiting for the generation to change.
		// The loop handles spurious wakeups.
		while (Atomics.load(frameState, generationOffset) === myGeneration) {
			await Atomics.waitAsync(frameState, generationOffset, myGeneration).value
		}
		// We have woken up and are no longer idle. Decrement the counter.
		Atomics.sub(frameState, idleOffset, 1n)
	}

	/**
	 * Wakes up a specified number of sleeping threads (main or worker).
	 * This is called when new work becomes available that an idle thread could potentially pick up.
	 * @private
	 */
	_wakeIdleThreads(count = Infinity) {
		const frameState = this.frameState
		const idleOffset = FRAME_STATE_IDLE_THREADS_OFFSET
		const generationOffset = FRAME_STATE_SLEEP_GENERATION_OFFSET

		// Only notify if there are actually threads waiting. This is a crucial optimization
		// to avoid the overhead of a `notify` call when all threads are busy.
		const idleCount = Atomics.load(frameState, idleOffset)
		if (idleCount > 0n) {
			// Increment the generation to signal a wakeup event.
			Atomics.add(frameState, generationOffset, 1n)
			// Notify ALL threads waiting on the generation counter to avoid lost wakeups.
			Atomics.notify(frameState, generationOffset, count)
		}
	}

	/**
	 * Executes a single job.
	 * @param {number} jobId - The ID of the job to execute.
	 * @param {number} threadId - The ID of the thread executing the job.
	 * @private
	 */
	_executeJob(jobId, threadId, frameId) {
		const jobsView = this.jobsView
		const jobOffset = jobId * JOB_STRIDE_IN_U32

		const taskId = jobsView[jobOffset + JOB_TASK_ID_OFFSET]
		const jobPayload = jobsView[jobOffset + JOB_PAYLOAD_OFFSET]

		const startTime = performance.now()
		const jobType = jobPayload >> 24
		const task = taskRegistry.getTask(taskId)

		try {
			if (!task) {
				console.error(`[Scheduler] No task found for ID ${taskId} during job execution.`)
			} else if (jobType === JOB_TYPE.MAIN) {
				task.function(this.perFrameContext)
			} else if (jobType === JOB_TYPE.KERNEL) {
				const oldFrameContext = self.frameContext
				self.frameContext = this.perFrameContext // Make it global for the kernel

				const kernelId = jobsView[jobOffset + JOB_KERNEL_ID_OFFSET]
				const kernelFn = kernelRegistry.idToKernel.get(kernelId)
				if (!kernelFn) {
					console.error(`[Scheduler] Main thread could not find kernel function for ID ${kernelId}`)
				} else {
					// Flat per-task context (a task is 1:1 with its kernel).
					const context = this.systemManager.taskContexts[taskId] || {}
					kernelFn(jobPayload & 0x00ffffff, context, this.mainThreadKernelContext)
				}
				self.frameContext = oldFrameContext // Restore global context
			}
		} catch (error) {
			console.error(`[Scheduler] Error executing job for task "${task ? task.name : taskId}" (ID: ${taskId}):`, error)
		}

		const endTime = performance.now()
		const duration = endTime - startTime
		this.recordTaskTiming(taskId, jobType, duration)

		// After "execution", process the job's dependents.
		this._processDependents(jobId, threadId, frameId)

		// Finally, increment the global completed jobs counter.
		const frameState = this.frameState
		const newCompletedJobs = Atomics.add(frameState, FRAME_STATE_COMPLETED_JOBS_OFFSET, 1n) + 1n
		const totalJobs = Atomics.load(frameState, FRAME_STATE_TOTAL_JOBS_OFFSET)

		if (newCompletedJobs >= totalJobs) {
			// This thread just completed the last job. It is responsible for waking up any
			// other threads that may have gone to sleep before realizing the frame was finished.
			// This prevents the "completion race" deadlock.
			this._wakeIdleThreads()
		}
	}

	/**
	 * After a job completes, this function decrements the dependency counters
	 * of all its dependent jobs. If a dependent's counter reaches zero, it is
	 * enqueued to be executed.
	 * @param {number} completedJobId - The ID of the job that just finished.
	 * @param {number} currentThreadId - The ID of the thread that finished the job.
	 * @private
	 */
	_processDependents(completedJobId, currentThreadId, frameId) {
		const jobsView = this.jobsView
		const dependentsView = this.dependentsView

		const jobOffset = completedJobId * JOB_STRIDE_IN_U32
		const depListStart = jobsView[jobOffset + JOB_DEP_LIST_START_OFFSET]
		const depListCount = jobsView[jobOffset + JOB_DEP_LIST_COUNT_OFFSET]

		// Reuse pre-allocated arrays to avoid GC pressure in this hot path.
		// This mirrors the optimization made in the worker's processDependents.
		this.reusableUnlockedMTOJobs.length = 0
		this.reusableUnlockedAnyJobs.length = 0
		const unlockedMTOJobs = this.reusableUnlockedMTOJobs
		const unlockedAnyJobs = this.reusableUnlockedAnyJobs

		for (let i = 0; i < depListCount; i++) {
			const dependentJobId = dependentsView[depListStart + i]
			const dependentJobOffset = dependentJobId * JOB_STRIDE_IN_U32

			// Atomically decrement the counter and check if it reached zero.
			if (Atomics.sub(jobsView, dependentJobOffset + JOB_DEP_COUNTER_OFFSET, 1) === 1) {
				// The counter was 1 before we subtracted, so it's now 0.
				// This job is now ready to run.
				const affinity = jobsView[dependentJobOffset + JOB_AFFINITY_OFFSET]

				if (affinity === JOB_AFFINITY.MAIN_THREAD) {
					// This is an MTO job. Push it to the private inbox.
					unlockedMTOJobs.push(dependentJobId)
				} else {
					// This is an ANY_THREAD job. The main thread must distribute it.
					unlockedAnyJobs.push(dependentJobId)
				}
			}
		}

		// Batch-enqueue the unlocked jobs.
		for (const jobId of unlockedMTOJobs) {
			this.mainThreadInbox.push(jobId)
		}

		if (unlockedAnyJobs.length > 0) {
			this.mainThreadDeque.pushBatch(unlockedAnyJobs)
			this._wakeIdleThreads(unlockedAnyJobs.length)
		}
	}

	/**
	 * Helper to create a dependency between two jobs using the allocation-free linked list.
	 * @param {object} prereqJob - The job that must run first.
	 * @param {object} dependentJob - The job that depends on the first one.
	 * @private
	 */
	_addDependency(prereqJob, dependentJob) {
		if (prereqJob.id === dependentJob.id) return

		// Get a node from the pre-allocated pool.
		const newNodeIndex = this.dependencyNodeCounter++
		if (newNodeIndex >= MAX_DEPENDENTS) {
			this.dependencyNodeCounter-- // Reclaim the slot we didn't use
			console.warn(`[Scheduler] Exceeded MAX_DEPENDENTS during graph build. Dropping dependency.`)
			return
		}
		const newNode = this.dependencyNodePool[newNodeIndex]
		newNode.dependentId = dependentJob.id
		newNode.next = -1

		// Append it to the prerequisite job's linked list of dependents.
		if (prereqJob.dependentsHead === -1) {
			prereqJob.dependentsHead = newNodeIndex
		} else {
			this.dependencyNodePool[prereqJob.dependentsTail].next = newNodeIndex
		}
		prereqJob.dependentsTail = newNodeIndex
		prereqJob.dependentsCount++
		dependentJob.dependencyCounter++
	}

	/**
	 * (DEBUG) Retrieves human-readable information about a specific job from the SAB.
	 * This is useful for logging and debugging, as it can be called from the main thread
	 * to understand what job a worker is referring to by its ID.
	 * @param {number} jobId The ID of the job to inspect.
	 * @returns {object | null} An object with job details, or null if the job ID is invalid.
	 */
	getJobInfo(jobId) {
		if (jobId < 0 || jobId >= this.jobCounter) {
			return null // Invalid job ID
		}

		const jobsView = this.jobsView
		const jobOffset = jobId * JOB_STRIDE_IN_U32

		// Read the raw data back from the SAB.
		const taskId = jobsView[jobOffset + JOB_TASK_ID_OFFSET]
		const jobPayload = jobsView[jobOffset + JOB_PAYLOAD_OFFSET]

		// Unpack the data into a human-readable format.
		const task = taskRegistry.getTask(taskId)
		const jobTypeNum = jobPayload >> 24
		const payload = jobPayload & 0x00ffffff

		const jobTypeName = jobTypeNum === JOB_TYPE.KERNEL ? 'kernel' : 'main'
		const info = { jobId, taskName: task ? task.name : taskId, jobType: jobTypeName }
		if (jobTypeNum === JOB_TYPE.KERNEL) info.payload = payload
		return info
	}
}
