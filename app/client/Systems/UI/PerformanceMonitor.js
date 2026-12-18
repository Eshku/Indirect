import { TASK_TYPE } from '@managers/SystemManager/TaskLayout.js'
import { taskRegistry } from '@managers/SystemManager/TaskRegistry.js'
const ecs = await import('@core/ecs.js')

const { engine } = await import(`@client/Engine.js`)
const { systemManager } = engine.getManagers()

// --- Constants for Configuration ---
const PANEL_UPDATE_INTERVAL_S = 1 // Seconds
const STATS_WINDOW_DURATION_S = 3.0 // Calculate stats over the last 3 seconds.
const BREACHING_THRESHOLD_MS = 8.0 // Threshold for a single task time to be colored red.
const LIST_REFRESH_INTERVAL_S = 1.0 // How often to re-sort and select the top tasks.
const FRAME_TIME_WARNING_THRESHOLD_MS = 15.0 // ms. Log a console warning if total frame time is breached.
const TOP_TASKS_COUNT = 5 // How many of the slowest tasks to show by default.
const PERFORMANCE_MONITOR_CSS_PATH = './assets/web/performance-monitor.css'
/**
 * A task-based performance monitor that displays execution times of ECS tasks in a UI panel.
 * It reads timing data collected by the Scheduler each frame and provides a stable, readable display
 * with average and max timings, filtering, and a clear layout.
 *
 * ### Developer Note: What is Measured?
 *
 * The performance monitor provides timings for main-thread tasks only. Kernel (parallel) tasks
 * running on Web Workers are skipped  they would require per-job overhead and cross-thread sync.
 *
 * Timing data comes from the Scheduler (exposed via SystemManager.getTaskTimings()), keyed by task name.
 * Each task's timing object uses JOB_TYPE enum keys plus `total`:
 *
 * - **`[JOB_TYPE.MAIN]`**: Time spent in main-thread task execution this frame.
 * - **`[JOB_TYPE.KERNEL]`**: Time spent in kernel (parallel) job execution this frame.
 * - **`total`**: Total execution time (main + kernel) for the task this frame.
 *
 * Timing is recorded by the Scheduler after each job completes, so only tasks that actually
 * ran this frame appear. Kernel tasks running on Web Workers are skipped for UI clarity
 * (they would require per-job overhead and cross-thread sync).
 *
 * The `Render` and `Entity Command Buffer` entries are also tracked as tasks.
 */
export class PerformanceMonitor {
	constructor(systemManager, taskRegistry) {
		this.systemManager = systemManager
		this.taskRegistry = taskRegistry
		this.panel = null
		this.tasksListBody = null
		this.categoryElements = new Map() // taskId -> {container, name, avg, max, hr}
		this.categories = new Set() // taskIds shown as special category rows
		this.categoryOrder = [] // registration order of category taskIds
		this.summaryElements = { container: null, name: null, avg: null, max: null, hr: null }
		this.taskRowElements = new Map() // taskId -> {container, name, avg, max}
		this.pinnedSeparator = null
		this.pinnedTasks = new Set() // Task IDs to always show at the top.
		this.topUnpinnedTasks = [] // Cache of task IDs to display in the unpinned list.
		this.timeAccumulator = 0
		this.listUpdateAccumulator = 0
		this.history = {} // taskId -> { times: number[], timestamps: number[], avg: number, max: number, count: number }
		// Per-frame scratch arrays for task IDs/times
		this._currentFrameIds = [] // number[]
		this._currentFrameTimes = [] // number[]
		this.loggableWarningTasks = [] // Pre-allocated for logging warnings
		this.untrackedTasks = new Set() // Task IDs to permanently ignore.
		// Pre-resolved timing keys built once at init to avoid per-frame string coercion.
		this.trackedTimingKeys = [] // Array of task ID numbers that have timing data
		this.taskIsKernel = new Map() // taskId -> true if kernel task (skipped in UI)
		this.styleLink = null // Dynamically loaded <link> for monitor CSS
		// Reusable scratch arrays/Set for the once-per-second display pass
		this._scratchIds = [] // number[]
		this._scratchPinned = [] // number[]
		this._scratchUnpinned = [] // number[]
		this._scratchDisplayed = [] // number[]
		this._scratchNodes = [] // HTMLElement[]
		this._scratchActive = new Set() // number
	}
	
	init() {
		// Pre-track special "pseudo-tasks" that always appear as categories.
		// Render is a real task; Entity Command Buffer is a scheduler phase (sentinel ID 0).
		const renderTask = this.taskRegistry.getTaskByName('Render')
		if (renderTask) {
			this.track(renderTask.id, true)
		}
		this.track(0, true)
		this._createPanel()
		// Pre-resolve timing keys: scan current taskTimings and classify each key.
		this._rebuildTimingKeys()
		// Expose for console access.
		window.performanceMonitor = this
	}

	/**
	 * Rebuilds the pre-resolved timing key list from current taskTimings.
	 * Called once at init. Keys are classified as kernel or non-kernel for filtering.
	 * @private
	 */
	_rebuildTimingKeys() {
		this.trackedTimingKeys.length = 0
		this.taskIsKernel.clear()
		const timings = this.systemManager.getTaskTimings()
		for (const key in timings) {
			this._registerTask(Number(key))
		}
	}

	resetTask(taskId) {
		const h = this.history[taskId]
		if (h) {
			// Clear the history arrays for the task to ensure fresh stats after HMR.
			h.times.length = 0
			h.timestamps.length = 0
			h.avg = 0
			h.max = 0
			h.count = 0
		}
		// Pinned states are preserved as they are keyed by ID, which is desirable.
		// The UI row will be updated on the next display update. If history is empty, it will temporarily disappear.
	}
	/**
	 * Creates an empty history entry for a task if one doesn't exist yet.
	 * Internal helper — not part of the public API. Use {@link monitor} to register tasks.
	 * @param {number} taskId - The task ID (as registered via ecs.registerTask).
	 * @private
	 */
	_createHistory(taskId) {
		if (!this.history[taskId]) {
			this.history[taskId] = {
				times: [], // ring buffer of frame times (numbers only)
				timestamps: [], // parallel ring buffer of timestamps
				avg: 0,
				max: 0,
				count: 0,
			}
		}
	}
	/**
	 * Registers a task ID for timing tracking: classifies kernel vs main-thread,
	 * adds non-kernel tasks to the per-frame iteration list (trackedTimingKeys),
	 * and ensures a history entry exists. Idempotent — safe to call repeatedly.
	 * @param {number} taskId - The task ID to register.
	 * @private
	 */
	_registerTask(taskId) {
		if (this.untrackedTasks.has(taskId)) return
		const task = this.taskRegistry.getTask(taskId)
		const isKernel = task ? task.type === TASK_TYPE.KERNEL : false
		this.taskIsKernel.set(taskId, isKernel)
		// Only track non-kernel tasks (kernel tasks are parallel, skipped for UI clarity).
		if (!isKernel && !this.trackedTimingKeys.includes(taskId)) {
			this.trackedTimingKeys.push(taskId)
		}
		this._createHistory(taskId)
	}
	/**
	 * Public API to register a task ID for tracking, optionally as a category row.
	 * Categories are rendered as dedicated special rows at the top of the panel
	 * (e.g. Render, Entity Command Buffer) and are excluded from the regular task list.
	 * Total frame time remains a hardcoded summary row at the bottom.
	 * @param {number} taskId - The task ID to register.
	 * @param {boolean} [isCategory] - If true, renders as a special category row instead of a regular task row.
	 * @param {number} [order] - Optional insertion index in the category order. Omitted appends at the end.
	 * @returns {boolean} Whether the task ID was newly registered as a category.
	 */
	track(taskId, isCategory = false, order) {
		if (typeof taskId !== 'number' || !Number.isFinite(taskId)) {
			console.warn('PerformanceMonitor.track: Invalid task ID provided.')
			return false
		}
		if (!isCategory && typeof order === 'number') {
			console.warn(`PerformanceMonitor.track: 'order' only applies to categories. Ignored for task ID ${taskId}.`)
		}
		let newlyCategory = false
		if (isCategory && !this.categories.has(taskId)) {
			this.categories.add(taskId)
			if (typeof order === 'number') {
				this.categoryOrder.splice(order, 0, taskId)
			} else {
				this.categoryOrder.push(taskId)
			}
			this._createCategoryRow(taskId)
			this._appendCategoryElement(taskId)
			newlyCategory = true
		}
		this._registerTask(taskId)
		return newlyCategory
	}
	/**
	 * Called once per render group tick.
	 * @param {number} deltaTime - The frame's delta time.
	 */
	updateTimings(deltaTime) {
		this.listUpdateAccumulator += deltaTime
		const now = performance.now()
		// --- New logic for frame time warning ---
		this._currentFrameIds.length = 0 // Clear without re-allocating
		this._currentFrameTimes.length = 0
		let currentFrameTotalTime = 0
		// --- Discover new tasks from taskTimings not yet tracked ---
		// This runs every frame so tasks that start executing after init
		// (when taskTimings was empty) get picked up automatically.
		const timings = this.systemManager.getTaskTimings()
		for (const key in timings) {
			this._registerTask(Number(key))
		}
		// Iterate pre-resolved timing keys — zero per-frame string coercion.
		for (let i = 0; i < this.trackedTimingKeys.length; i++) {
			const taskId = this.trackedTimingKeys[i]
			// If the task has been explicitly untracked, ignore its timings.
			if (this.untrackedTasks.has(taskId)) {
				continue
			}
			const timingData = this.systemManager.getTaskTimings()[taskId]
			if (!timingData || timingData.total === 0) continue
			// --- Accumulate for frame time warning ---
			currentFrameTotalTime += timingData.total
			this._currentFrameIds.push(taskId)
			this._currentFrameTimes.push(timingData.total)
			// Store frame time as raw numbers in parallel arrays — no object allocation.
			const h = this.history[taskId]
			h.times.push(timingData.total)
			h.timestamps.push(now)
		}
		// --- Check and log frame time warning ---
		if (currentFrameTotalTime >= FRAME_TIME_WARNING_THRESHOLD_MS) {
			// Build an index array and sort by time (descending) — only on breach.
			const indices = []
			for (let i = 0; i < this._currentFrameTimes.length; i++) {
				indices.push(i)
			}
			indices.sort((a, b) => this._currentFrameTimes[b] - this._currentFrameTimes[a])
			this.loggableWarningTasks.length = 0
			const count = Math.min(indices.length, TOP_TASKS_COUNT)
			for (let i = 0; i < count; i++) {
				const idx = indices[i]
				this.loggableWarningTasks.push({
					Task: this._currentFrameIds[idx],
					'Time (ms)': this._currentFrameTimes[idx].toFixed(3),
				})
			}
		}
	}
	/**
	 * Processes accumulated history and updates the DOM.
	 * Called once per render group tick (throttled by PANEL_UPDATE_INTERVAL_S).
	 * @param {number} deltaTime - The frame's delta time.
	 */
	updateDisplay(deltaTime) {
		// 2. Check if it's time to update the display.
		this.timeAccumulator += deltaTime
		if (this.timeAccumulator < PANEL_UPDATE_INTERVAL_S) return
		// 3. Process history and render all panels
		this._processAndUpdate()
		// 4. Reset for the next interval.
		this.timeAccumulator -= PANEL_UPDATE_INTERVAL_S
	}
	/**
	 * Injects a <link> element into the document head for the monitor's CSS.
	 * @private
	 */
	_injectStyles() {
		const styleId = 'performance-monitor-styles'
		if (document.getElementById(styleId)) return
		const link = document.createElement('link')
		link.id = styleId
		link.rel = 'stylesheet'
		link.href = PERFORMANCE_MONITOR_CSS_PATH
		this.styleLink = link
		document.head.appendChild(link)
	}
	/**
	 * Public API to programmatically pin a task for tracking.
	 * Pinned tasks are always visible at the top of the monitor.
	 * @param {...number} taskIds - The ID(s) of the task(s) to pin.
	 */
	pin(...taskIds) {
		if (taskIds.length === 0) {
			console.warn('PerformanceMonitor.pin: Please provide at least one task ID.')
			return false
		}
		let changed = false
		for (const taskId of taskIds) {
			if (typeof taskId !== 'number' || !Number.isFinite(taskId)) {
				console.warn(`PerformanceMonitor.pin: Invalid task ID provided: ${taskId}. Skipping.`)
				continue
			}
			if (!this.pinnedTasks.has(taskId)) {
				this.pinnedTasks.add(taskId)
				changed = true
			}
		}
		this._renderTasksList()
		return changed
	}
	/**
	 * Public API to programmatically un-pin a task.
	 * @param {...number} taskIds - The ID(s) of the task(s) to unpin.
	 */
	unpin(...taskIds) {
		if (taskIds.length === 0) {
			console.warn('PerformanceMonitor.unpin: Please provide at least one task ID.')
			return false
		}
		let changed = false
		for (const taskId of taskIds) {
			if (typeof taskId !== 'number' || !Number.isFinite(taskId)) {
				console.warn(`PerformanceMonitor.unpin: Invalid task ID provided: ${taskId}. Skipping.`)
				continue
			}

			if (this.pinnedTasks.delete(taskId)) {
				changed = true
			}
		}
		this._renderTasksList()
		return changed
	}
	/**
	 * Public API to un-pin all currently tracked tasks.
	 */
	unpinAll() {
		if (this.pinnedTasks.size === 0) {
			return false
		}
		const changed = this.pinnedTasks.size > 0
		this.pinnedTasks.clear()

		this._renderTasksList()

		return changed
	}
	/**
	 * Public API to completely stop tracking a task.
	 * @param {number} taskId - The ID of the task to untrack.
	 */
	untrack(taskId) {
		if (typeof taskId !== 'number' || !Number.isFinite(taskId)) {
			console.warn('PerformanceMonitor.untrack: Please provide a valid task ID.')
			return
		}

		if (!this.history[taskId]) {
			console.log(`PerformanceMonitor: Task "${taskId}" is not being tracked.`)
			return
		}

		if (this.categories.has(taskId)) {
			console.warn(`PerformanceMonitor: Cannot untrack category "${taskId}". Categories are persistent.`)
			return
		}

		this.untrackedTasks.add(taskId)
		delete this.history[taskId]
		this.pinnedTasks.delete(taskId)
		const row = this.taskRowElements.get(taskId)

		if (row) {
			row.container.remove()
			this.taskRowElements.delete(taskId)
		}

		console.log(`PerformanceMonitor: Stopped tracking "${taskId}".`)
	}
	/**
	 * Public API to stop tracking all tasks that are not currently pinned.
	 */
	untrackNotPinned() {
		const tasksToUntrack = Object.keys(this.history).map(Number).filter(
			taskId => !this.pinnedTasks.has(taskId) && !this.categories.has(taskId),
		)

		if (tasksToUntrack.length === 0) {
			console.log('PerformanceMonitor: No unpinned tasks to untrack.')
			return
		}

		for (const taskId of tasksToUntrack) {
			this.untrack(taskId)
		}

		this._processAndUpdate()
	}
	/**
	 * Returns a sorted list of all task IDs currently being tracked.
	 * @returns {number[]} A sorted array of task IDs.
	 */
	getTaskNames() {
		return Object.keys(this.history).map(Number).sort((a, b) => a - b)
	}
	_processAndUpdate() {
		this._calculateCurrentStats()
		// Render all sections with the new data (stats live on this.history entries).
		this._renderTasksList()
		// Render each registered category as a special row.
		for (const taskId of this.categoryOrder) {
			const elements = this.categoryElements.get(taskId)
			if (elements) {
				this._renderSpecialRow(this.history[taskId], elements, taskId, false)
			}
		}
		const totalStats = this._computeTotalFrameTimeStats()
		this._renderSummary(totalStats)
	}
	/**
	 * Processes the timing history, prunes old data, and calculates avg/max stats for the current window.
	 * Stats are written in place onto each this.history[taskId] entry — zero object allocation.
	 * @private
	 */
	_calculateCurrentStats() {
		const displayNow = performance.now()
		const windowStartTime = displayNow - STATS_WINDOW_DURATION_S * 1000
		for (const taskIdStr in this.history) {
			const taskId = Number(taskIdStr)
			const h = this.history[taskId]
			// Prune old entries. Use a while loop for efficiency.
			while (h.timestamps.length > 0 && h.timestamps[0] < windowStartTime) {
				h.times.shift()
				h.timestamps.shift()
			}
			if (h.times.length === 0) {
				h.avg = 0
				h.max = 0
				h.count = 0
				continue
			}
			// Calculate stats from the remaining (current window) history.
			let totalTime = 0
			let maxTime = 0
			for (let i = 0; i < h.times.length; i++) {
				const t = h.times[i]
				totalTime += t
				if (t > maxTime) {
					maxTime = t
				}
			}
			h.avg = totalTime / h.times.length
			h.max = maxTime
			h.count = h.times.length
		}
	}
	/**
	 * Computes total frame time stats as the sum of averages/maxes of all tracked tasks.
	 * Replaces the removed "Total Frame Time" pseudo-task so only the "Total" summary row remains.
	 * @returns {{avg: number, max: number, count: number}}
	 * @private
	 */
	_computeTotalFrameTimeStats() {
		let totalAvg = 0
		let totalMax = 0
		let count = 0
		for (const taskIdStr in this.history) {
			const taskId = Number(taskIdStr)
			const h = this.history[taskId]
			if (h.count > 0) {
				totalAvg += h.avg
				totalMax += h.max
				count++
			}
		}
		return { avg: totalAvg, max: totalMax, count }
	}
	/**
	 * Generic renderer for special, always-visible rows like CommandBuffer and Renderer.
	 * @param {object} data - The stats object for the row.
	 * @param {object} elements - The DOM elements for the row.
	 * @param {number} taskId - The internal task ID of the row.
	 * @private
	 */
	_renderSpecialRow(data, elements, taskId, isSingleValue = false) {
		const { container, avg, max, hr } = elements
		if (!container) return
		if (!data || data.count === 0) {
			container.classList.add('hidden')
			if (hr) hr.classList.add('hidden')
			return
		}

		container.classList.remove('hidden')
		if (hr) hr.classList.remove('hidden')

		const breachValue = isSingleValue ? data.avg : data.max
		const isBreaching = breachValue >= BREACHING_THRESHOLD_MS
		container.classList.toggle('breaching', isBreaching)
		if (isSingleValue) {
			avg.textContent = data.avg.toFixed(3)
			max.textContent = '-'
		} else {
			avg.textContent = data.avg.toFixed(3)
			max.textContent = data.max.toFixed(3)
		}
	}
	_updateTaskRow(rowElements, taskId) {
		const h = this.history[taskId]
		const avg = h.avg
		const max = h.max
		const isBreaching = max >= BREACHING_THRESHOLD_MS
		const isPinned = this.pinnedTasks.has(taskId)
		const { container, name: nameEl, avg: avgEl, max: maxEl } = rowElements
		const taskName = taskId === 0 ? 'Entity Command Buffer' : this.taskRegistry.getTask(taskId)?.name ?? String(taskId)
		container.dataset.taskId = taskId
		container.title = `${taskName} (Click to ${isPinned ? 'unpin' : 'pin'})`
		container.classList.toggle('pinned', isPinned)
		container.classList.toggle('breaching', isBreaching)
		nameEl.textContent = taskName
		avgEl.textContent = avg.toFixed(3)
		maxEl.textContent = max.toFixed(3)
	}
	_renderTasksList() {
		if (!this.tasksListBody) return
		const { pinned, unpinnedToDisplay } = this._getDisplayedTasks()
		this._reconcileTaskRows(pinned, unpinnedToDisplay)
	}
	/**
	 * Filters and sorts all task stats into pinned and unpinned lists for display.
	 * Works with task IDs only — zero object allocation.
	 * @returns {{pinned: number[], unpinnedToDisplay: number[]}}
	 * @private
	 */
	_getDisplayedTasks() {
		// Collect all task IDs that have data in the current window.
		this._scratchIds.length = 0
		for (const taskIdStr in this.history) {
			const taskId = Number(taskIdStr)
			if (this.categories.has(taskId)) continue
			const h = this.history[taskId]
			if (h.count > 0) {
				this._scratchIds.push(taskId)
			}
		}
		// Split into pinned and unpinned.
		this._scratchPinned.length = 0
		this._scratchUnpinned.length = 0
		for (const taskId of this._scratchIds) {
			if (this.pinnedTasks.has(taskId)) {
				this._scratchPinned.push(taskId)
			} else {
				this._scratchUnpinned.push(taskId)
			}
		}
		this._scratchPinned.sort((a, b) => a - b)
		// Re-sort unpinned by avg (descending) only on the list-refresh interval.
		const shouldUpdateList = this.listUpdateAccumulator >= LIST_REFRESH_INTERVAL_S
		if (shouldUpdateList) {
			this.listUpdateAccumulator -= LIST_REFRESH_INTERVAL_S
			this._scratchUnpinned.sort((a, b) => this.history[b].avg - this.history[a].avg)
		}
		// Build the top-N unpinned display list into the reused scratch array.
		this.topUnpinnedTasks.length = 0
		const displayCount = Math.min(this._scratchUnpinned.length, TOP_TASKS_COUNT)
		for (let i = 0; i < displayCount; i++) {
			this.topUnpinnedTasks[i] = this._scratchUnpinned[i]
		}
		return { pinned: this._scratchPinned, unpinnedToDisplay: this.topUnpinnedTasks }
	}
	/**
	 * Updates the DOM to reflect the desired list of tasks.
	 * Uses pre-allocated scratch arrays and Set
	 * @param {number[]} pinnedTasks - Array of pinned task IDs to display.
	 * @param {number[]} unpinnedToDisplay - Array of top unpinned task IDs to display.
	 * @private
	 */
	_reconcileTaskRows(pinnedTasks, unpinnedToDisplay) {
		// Build the full list of displayed task IDs into the reused scratch array.
		this._scratchDisplayed.length = 0
		for (const taskId of pinnedTasks) {
			this._scratchDisplayed.push(taskId)
		}
		for (const taskId of unpinnedToDisplay) {
			this._scratchDisplayed.push(taskId)
		}
		// Track active IDs in the reused Set.
		this._scratchActive.clear()
		for (const taskId of this._scratchDisplayed) {
			this._scratchActive.add(taskId)
		}
		// Update or create rows for each displayed task.
		for (const taskId of this._scratchDisplayed) {
			let row = this.taskRowElements.get(taskId)
			if (!row) {
				row = this._createTaskRow()
				this.taskRowElements.set(taskId, row)
			}
			this._updateTaskRow(row, taskId)
		}
		// Remove rows for tasks no longer displayed.
		for (const [taskId, row] of this.taskRowElements.entries()) {
			if (!this._scratchActive.has(taskId)) {
				row.container.remove()
				this.taskRowElements.delete(taskId)
			}
		}
		// Reorder DOM nodes to match the desired order.
		const body = this.tasksListBody
		this._scratchNodes.length = 0
		for (const taskId of pinnedTasks) {
			this._scratchNodes.push(this.taskRowElements.get(taskId).container)
		}
		if (pinnedTasks.length > 0 && unpinnedToDisplay.length > 0) {
			this.pinnedSeparator.classList.remove('hidden')
			this._scratchNodes.push(this.pinnedSeparator)
		} else {
			this.pinnedSeparator.classList.add('hidden')
		}
		for (const taskId of unpinnedToDisplay) {
			this._scratchNodes.push(this.taskRowElements.get(taskId).container)
		}
		let currentElement = body.firstChild
		for (const node of this._scratchNodes) {
			if (currentElement === node) {
				currentElement = currentElement.nextSibling
			} else {
				body.insertBefore(node, currentElement)
			}
		}
		while (currentElement) {
			const next = currentElement.nextSibling
			body.removeChild(currentElement)
			currentElement = next
		}
	}
	_renderSummary(totalFrameTimeStats) {
		const { container, avg, max, hr } = this.summaryElements
		if (!container) return
		if (!totalFrameTimeStats || totalFrameTimeStats.count === 0) {
			container.classList.add('hidden')
			hr.classList.add('hidden')
			return
		}
		const isBreaching = totalFrameTimeStats.max >= FRAME_TIME_WARNING_THRESHOLD_MS
		container.classList.remove('hidden')
		hr.classList.remove('hidden')
		container.classList.toggle('breaching', isBreaching)
		avg.textContent = totalFrameTimeStats.avg.toFixed(3)
		max.textContent = totalFrameTimeStats.max.toFixed(3)
	}
	/**
	 * Creates a special row DOM structure for a category task ID and stores it in categoryElements.
	 * @param {number} taskId - The category task ID.
	 * @private
	 */
	_createCategoryRow(taskId) {
		const taskName = taskId === 0 ? 'Entity Command Buffer' : this.taskRegistry.getTask(taskId)?.name ?? String(taskId)
		const hr = this._createStyledElement('hr', 'section-hr')
		hr.classList.add('hidden')
		const row = this._createRowElements(`<strong>${taskName}</strong>`)
		row.container.title = taskName
		row.container.classList.add('hidden', 'category-row')
		this.categoryElements.set(taskId, { ...row, hr })
	}
	/**
	 * Appends (or inserts before Total) a category's DOM into the panel.
	 * Used when a category is registered after init (runtime).
	 * @param {number} taskId - The category task ID.
	 * @private
	 */
	_appendCategoryElement(taskId) {
		const elements = this.categoryElements.get(taskId)
		if (!elements || !this.panel) return
		const anchor = this.summaryElements ? this.summaryElements.hr : null
		if (anchor && anchor.parentNode === this.panel) {
			this.panel.insertBefore(elements.hr, anchor)
			this.panel.insertBefore(elements.container, anchor)
		} else {
			this.panel.append(elements.hr, elements.container)
		}
	}
	_createPanel() {
		this.panel = this._createStyledElement('div')
		this.panel.id = 'performance-monitor'
		this._injectStyles()
		this.panel.appendChild(this._createStyledElement('div', 'panel-title', 'Performance Monitor'))
		// Tasks List first (Systems), then categories, then Total summary at the end.
		this._createTasksListContainer()
		// Append registered category rows.
		for (const taskId of this.categoryOrder) {
			const elements = this.categoryElements.get(taskId)
			if (elements) {
				this.panel.append(elements.hr, elements.container)
			}
		}
		// Total summary — always last.
		const sHr = this._createStyledElement('hr', 'section-hr')
		sHr.classList.add('hidden')
		const sRow = this._createRowElements('<strong>Total</strong>', true)
		sRow.container.title = 'Total Frame Time (Sum of Averages)'
		sRow.container.classList.add('hidden', 'total-row')
		this.summaryElements = { ...sRow, hr: sHr }
		this.panel.append(this.summaryElements.hr, this.summaryElements.container)
		document.body.appendChild(this.panel)
	}
	_createTasksListContainer() {
		const tasksListContainer = document.createElement('div')
		tasksListContainer.addEventListener('click', event => {
			event.preventDefault()
			const row = event.target.closest('[data-task-id]')
			if (row) {
				const taskId = Number(row.dataset.taskId)
				if (this.pinnedTasks.has(taskId)) {
					this.unpin(taskId)
				} else {
					this.pin(taskId)
				}
			}
		})
		const header = this._createStyledElement('div', 'systems-header')
		const nameHeader = this._createStyledElement('span', 'systems-header-name', 'Task')
		const avgHeader = this._createStyledElement('span', 'systems-header-value', 'Avg')
		const maxHeader = this._createStyledElement('span', 'systems-header-value', 'Max')
		header.append(nameHeader, avgHeader, maxHeader)
		this.tasksListBody = document.createElement('div')
		this.pinnedSeparator = this._createStyledElement('hr', 'pinned-separator')
		this.pinnedSeparator.classList.add('hidden')
		tasksListContainer.append(header, this.tasksListBody)
		this.panel.appendChild(tasksListContainer)
	}
	_createTaskRow() {
		const container = this._createStyledElement('div', 'system-row')
		const name = this._createStyledElement('span', 'system-row-name')
		const avg = this._createStyledElement('span', 'system-row-value')
		const max = this._createStyledElement('span', 'system-row-value')
		container.append(name, avg, max)
		return { container, name, avg, max }
	}
	_createRowElements(labelText, isBold = false) {
		const container = this._createStyledElement('div', isBold ? 'system-row system-row-bold' : 'system-row')
		const name = this._createStyledElement('span', 'system-row-name')
		name.innerHTML = labelText
		const avg = this._createStyledElement('span', 'system-row-value')
		const max = this._createStyledElement('span', 'system-row-value')
		container.append(name, avg, max)
		return { container, name, avg, max }
	}
	_createStyledElement(tag, className = '', textContent = '') {
		const el = document.createElement(tag)
		if (className) className.split(/\s+/).forEach(cls => el.classList.add(cls))
		if (textContent) el.textContent = textContent
		return el
	}
	destroy() {
		const styleId = 'performance-monitor-styles'
		const styleElement = document.getElementById(styleId)

		if (styleElement) {
			styleElement.remove()
		}

		window.performanceMonitor = null

		this.panel?.remove()
		this.panel = null
		this.summaryElements = null
		this.categoryElements.clear()
		this.categoryElements = null
		this.categories.clear()
		this.categoryOrder.length = 0
		this.taskRowElements?.clear()
		this.taskRowElements = null
		this.pinnedSeparator = null
		this.pinnedTasks.clear()
		this.history = {}
		this.untrackedTasks.clear()
		this.trackedTimingKeys.length = 0
		this.taskIsKernel.clear()

		this._scratchIds.length = 0
		this._scratchPinned.length = 0
		this._scratchUnpinned.length = 0
		this._scratchDisplayed.length = 0
		this._scratchNodes.length = 0
		this._scratchActive.clear()
		this.topUnpinnedTasks.length = 0

		this._currentFrameIds.length = 0
		this._currentFrameTimes.length = 0
	}
}

const monitor = new PerformanceMonitor(systemManager, taskRegistry)

ecs.registerTask({
	name: 'PerformanceMonitor Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => monitor.init(),
})

ecs.registerTask({
	name: 'PerformanceMonitor',
	frequency: 'render',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		monitor.updateTimings(deltaTime)
		monitor.updateDisplay(deltaTime)
	},
})
