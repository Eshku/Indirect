import { TASK_TYPE } from '@managers/SystemManager/TaskLayout.js'
import { taskRegistry } from '@managers/SystemManager/TaskRegistry.js'

const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { systemManager } = ecs
// --- Constants for Configuration ---
const PANEL_UPDATE_INTERVAL_S = 1 // Seconds
const STATS_WINDOW_DURATION_S = 3.0 // Calculate stats over the last 3 seconds.
const BREACHING_THRESHOLD_MS = 8.0 // Threshold for a single task time to be colored red.
const LIST_REFRESH_INTERVAL_S = 1.0 // How often to re-sort and select the top tasks.
const FRAME_TIME_WARNING_THRESHOLD_MS = 15.0 // ms. Log a console warning if total frame time is breached.
const TOP_TASKS_COUNT = 5 // How many of the slowest tasks to show by default.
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
 * Timing data comes from `SystemManager.systemTimings`, keyed by task name. Each task's timing
 * object has `{ total, details: { update, schedule, process } }` where:
 *
 * - **`total`**: Total execution time for the task this frame.
 * - **`details.update`**: `{ avg, max }` for update-phase time.
 * - **`details.schedule`**: `{ avg, max }` for job-creation time.
 * - **`details.process`**: `{ avg, max }` for job-execution time.
 *
 * The `Render` and `Entity Command Buffer` entries are also tracked as tasks.
 */
export class PerformanceMonitor {
	constructor(systemManager, taskRegistry) {
		this.systemManager = systemManager
		this.taskRegistry = taskRegistry
		this.panel = null
		this.systemsListBody = null
		this.rendererElements = { container: null, name: null, avg: null, max: null, hr: null }
		this.commandBufferElements = { container: null, name: null, avg: null, max: null, hr: null }
		this.summaryElements = { container: null, name: null, avg: null, max: null, hr: null }
		this.systemRowElements = new Map()
		this.pinnedSeparator = null
		this.lastProcessedStats = null
		this.pinnedSystems = new Set() // Tasks to always show at the top.
		this.expandedSystems = new Set() // Tasks whose detailed view is open.
		this.topUnpinnedSystems = [] // Cache of task names to display in the unpinned list.
		this.timeAccumulator = 0
		this.listUpdateAccumulator = 0
		this.history = {}
		this.currentFrameSystems = [] // Pre-allocate for warnings
		this.loggableWarningSystems = [] // Pre-allocate for logging warnings
		this.untrackedSystems = new Set() // Tasks to permanently ignore.
		// Pre-resolved timing keys  built once at init to avoid per-frame string coercion.
		this.trackedTimingKeys = [] // Array of task name strings that have timing data
		this.taskIsKernel = new Map() // taskName -> true if kernel task (skipped in UI)
	}
	init() {
		this._createPanel()
		// Pre-resolve timing keys: scan current systemTimings and classify each key.
		this._rebuildTimingKeys()
		// Pre-track special "pseudo-tasks" that always appear.
		this.trackSystem('Render')
		this.trackSystem('Entity Command Buffer')
		this.trackSystem('Total Frame Time')
		// Expose for console access.
		window.performanceMonitor = this
	}
	/**
	 * Rebuilds the pre-resolved timing key list from current systemTimings.
	 * Called once at init. Keys are classified as kernel or non-kernel for filtering.
	 * @private
	 */
	_rebuildTimingKeys() {
		this.trackedTimingKeys.length = 0
		this.taskIsKernel.clear()
		const timings = this.systemManager.systemTimings
		for (const key in timings) {
			const task = this.taskRegistry.getTaskByName(key)
			const isKernel = task ? task.type === TASK_TYPE.KERNEL : false
			this.taskIsKernel.set(key, isKernel)
			// Only track non-kernel tasks (kernel tasks are parallel, skipped for UI clarity).
			if (!isKernel) {
				this.trackedTimingKeys.push(key)
			}
		}
	}
	resetSystem(systemName) {
		if (this.history[systemName]) {
			// Clear the history for the system to ensure fresh stats after HMR.
			this.history[systemName].length = 0
		}
		// Pinned and expanded states are preserved as they are keyed by name, which is desirable.
		// The UI row will be updated on the next display update. If history is empty, it will temporarily disappear.
	}
	trackSystem(systemName) {
		if (!this.history[systemName]) {
			this.history[systemName] = []
		}
	}
	/**
	 * Collects timing data for all tracked tasks this frame.
	 * Called once per render group tick.
	 * @param {number} deltaTime - The frame's delta time.
	 */
	updateTimings(deltaTime) {
		this.listUpdateAccumulator += deltaTime
		const now = performance.now()
		// --- New logic for frame time warning ---
		this.currentFrameSystems.length = 0 // Clear without re-allocating
		let currentFrameTotalTime = 0
		// --- Discover new tasks from systemTimings not yet tracked ---
		// This runs every frame so tasks that start executing after init
		// (when systemTimings was empty) get picked up automatically.
		const timings = this.systemManager.systemTimings
		for (const taskName in timings) {
			if (this.untrackedSystems.has(taskName)) continue
			if (this.trackedTimingKeys.includes(taskName)) continue

			const task = this.taskRegistry.getTaskByName(taskName)
			const isKernel = task ? task.type === TASK_TYPE.KERNEL : false
			this.taskIsKernel.set(taskName, isKernel)

			if (!isKernel) {
				this.trackedTimingKeys.push(taskName)
			}

			if (!this.history[taskName]) {
				this.trackSystem(taskName)
			}
		}
		// Iterate pre-resolved timing keys  zero per-frame string coercion.
		for (let i = 0; i < this.trackedTimingKeys.length; i++) {
			const taskName = this.trackedTimingKeys[i]
			// If the task has been explicitly untracked, ignore its timings.
			if (this.untrackedSystems.has(taskName)) {
				continue
			}
			// Ensure the history array exists before pushing to it.
			if (!this.history[taskName]) {
				this.trackSystem(taskName)
			}
			const timingData = this.systemManager.systemTimings[taskName]
			if (!timingData) continue
			// --- Accumulate for frame time warning ---
			currentFrameTotalTime += timingData.total
			this.currentFrameSystems.push({ name: taskName, time: timingData.total })
			// Store the full timing object in history
			this.history[taskName].push({ time: timingData.total, details: timingData, timestamp: now })
		}
		// --- Check and log frame time warning ---
		if (currentFrameTotalTime >= FRAME_TIME_WARNING_THRESHOLD_MS) {
			this.currentFrameSystems.sort((a, b) => b.time - a.time)
			this.loggableWarningSystems.length = 0
			const count = Math.min(this.currentFrameSystems.length, TOP_TASKS_COUNT)
			for (let i = 0; i < count; i++) {
				const s = this.currentFrameSystems[i]
				this.loggableWarningSystems.push({ Task: s.name, 'Time (ms)': s.time.toFixed(3) })
			}
			//console.table(this.loggableWarningSystems)
		}
		this.history['Total Frame Time'].push({ time: currentFrameTotalTime, details: {}, timestamp: now })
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
	 * Injects a <style> block into the document head for the monitor's CSS.
	 * @private
	 */
	_injectStyles() {
		const styleId = 'performance-monitor-styles'
		if (document.getElementById(styleId)) return
		const style = document.createElement('style')
		style.id = styleId
		style.innerHTML = `
            #performance-monitor .system-row.pinned { background-color: rgba(255, 255, 100, 0.1); }
            #performance-monitor .system-row.breaching { color: #ff6b6b; }
            #performance-monitor .detail-row { display: none; background-color: rgba(255, 255, 255, 0.05); padding-left: 20px; font-style: italic; }
        `
		document.head.appendChild(style)
	}
	/**
	 * Public API to programmatically pin a task for tracking.
	 * Pinned tasks are always visible at the top of the monitor.
	 * @param {...string} taskNames - The name(s) of the task(s) to pin.
	 */
	pin(...taskNames) {
		if (taskNames.length === 0) {
			console.warn('PerformanceMonitor.pin: Please provide at least one task name.')
			return false
		}
		let changed = false
		for (const taskName of taskNames) {
			if (typeof taskName !== 'string' || !taskName) {
				console.warn(`PerformanceMonitor.pin: Invalid task name provided: ${taskName}. Skipping.`)
				continue
			}
			if (!this.pinnedSystems.has(taskName)) {
				this.pinnedSystems.add(taskName)
				changed = true
			}
		}
		if (this.lastProcessedStats) this._renderSystemsList(this.lastProcessedStats)
		return changed
	}
	/**
	 * Public API to programmatically un-pin a task.
	 * @param {...string} taskNames - The name(s) of the task(s) to unpin.
	 */
	unpin(...taskNames) {
		if (taskNames.length === 0) {
			console.warn('PerformanceMonitor.unpin: Please provide at least one task name.')
			return false
		}
		let changed = false
		for (const taskName of taskNames) {
			if (typeof taskName !== 'string' || !taskName) {
				console.warn(`PerformanceMonitor.unpin: Invalid task name provided: ${taskName}. Skipping.`)
				continue
			}
			if (this.pinnedSystems.delete(taskName)) {
				changed = true
			}
		}
		if (this.lastProcessedStats) this._renderSystemsList(this.lastProcessedStats)
		return changed
	}
	/**
	 * Public API to un-pin all currently tracked tasks.
	 */
	unpinAll() {
		if (this.pinnedSystems.size === 0) {
			return false
		}
		const changed = this.pinnedSystems.size > 0
		this.pinnedSystems.clear()
		if (this.lastProcessedStats) this._renderSystemsList(this.lastProcessedStats)
		return changed
	}
	/**
	 * Public API to completely stop tracking a task.
	 * @param {string} taskName - The name of the task to untrack.
	 */
	untrack(taskName) {
		if (typeof taskName !== 'string' || !taskName) {
			console.warn('PerformanceMonitor.untrack: Please provide a valid task name.')
			return
		}
		if (!this.history[taskName]) {
			console.log(`PerformanceMonitor: Task "${taskName}" is not being tracked.`)
			return
		}
		this.untrackedSystems.add(taskName)
		delete this.history[taskName]
		this.pinnedSystems.delete(taskName)
		const row = this.systemRowElements.get(taskName)
		if (row) {
			row.container.remove()
			this.systemRowElements.delete(taskName)
		}
		console.log(`PerformanceMonitor: Stopped tracking "${taskName}".`)
	}
	/**
	 * Public API to stop tracking all tasks that are not currently pinned.
	 */
	untrackNotPinned() {
		const systemsToUntrack = Object.keys(this.history).filter(
			name => !this.pinnedSystems.has(name) && name !== 'Render' && name !== 'Entity Command Buffer',
		)
		if (systemsToUntrack.length === 0) {
			console.log('PerformanceMonitor: No unpinned tasks to untrack.')
			return
		}
		for (const name of systemsToUntrack) {
			this.untrack(name)
		}
		this._processAndUpdate()
	}
	/**
	 * Returns a sorted list of all task names currently being tracked.
	 * @returns {string[]} A sorted array of task names.
	 */
	getTaskNames() {
		return Object.keys(this.history).sort()
	}
	_processAndUpdate() {
		const { rendererStats, commandBufferStats, otherSystemsStats, totalFrameTimeStats } = this._calculateCurrentStats()
		// Cache the stats needed for immediate re-rendering on UI interaction (pinning, toggling).
		this.lastProcessedStats = otherSystemsStats
		// Render all sections with the new data.
		this._renderSystemsList(otherSystemsStats)
		this._renderSpecialRow(rendererStats, this.rendererElements, 'Render', false)
		this._renderSpecialRow(commandBufferStats, this.commandBufferElements, 'Entity Command Buffer', false)
		this._renderSummary(totalFrameTimeStats)
	}
	/**
	 * Processes the timing history, prunes old data, and calculates avg/max stats for the current window.
	 * @returns {object} An object containing all calculated stats for the frame.
	 * @private
	 */
	_calculateCurrentStats() {
		const displayNow = performance.now()
		const windowStartTime = displayNow - STATS_WINDOW_DURATION_S * 1000
		const processedStats = {}
		for (const systemName in this.history) {
			const systemHistory = this.history[systemName]
			// Prune old entries. Use a while loop for efficiency.
			while (systemHistory.length > 0 && systemHistory[0].timestamp < windowStartTime) {
				systemHistory.shift()
			}
			if (systemHistory.length === 0) {
				delete this.history[systemName]
				continue
			}
			// Calculate stats from the remaining (current window) history.
			let totalTime = 0
			let maxTime = 0
			let totalUpdate = 0,
				totalSchedule = 0,
				totalProcess = 0,
				maxUpdate = 0,
				maxSchedule = 0,
				maxProcess = 0
			for (const record of systemHistory) {
				totalTime += record.time
				if (record.time > maxTime) {
					maxTime = record.time
				}
				if (typeof record.details === 'object') {
					const { update = 0, schedule = 0, process = 0 } = record.details
					totalUpdate += update
					totalSchedule += schedule
					totalProcess += process
					if (update > maxUpdate) maxUpdate = update
					if (schedule > maxSchedule) maxSchedule = schedule
					if (process > maxProcess) maxProcess = process
				}
			}
			const avgTime = totalTime / systemHistory.length
			const avgUpdate = totalUpdate / systemHistory.length
			const avgSchedule = totalSchedule / systemHistory.length
			const avgProcess = totalProcess / systemHistory.length
			processedStats[systemName] = {
				avg: avgTime,
				max: maxTime,
				count: systemHistory.length,
				details: {
					update: { avg: avgUpdate, max: maxUpdate },
					schedule: { avg: avgSchedule, max: maxSchedule },
					process: { avg: avgProcess, max: maxProcess },
				},
			}
		}
		const rendererStats = processedStats['Render']
		const commandBufferStats = processedStats['Entity Command Buffer']
		const totalFrameTimeStats = processedStats['Total Frame Time']
		const otherSystemsStats = { ...processedStats }
		delete otherSystemsStats['Render']
		delete otherSystemsStats['Entity Command Buffer']
		delete otherSystemsStats['Total Frame Time']
		return { rendererStats, commandBufferStats, otherSystemsStats, totalFrameTimeStats }
	}
	/**
	 * Generic renderer for special, always-visible rows like CommandBuffer and Renderer.
	 * @param {object} data - The stats object for the row.
	 * @param {object} elements - The DOM elements for the row.
	 * @param {string} systemName - The internal name and display name of the system.
	 * @private
	 */
	_renderSpecialRow(data, elements, systemName, isSingleValue = false) {
		const { container, avg, max, hr } = elements
		if (!container) return
		if (!data || data.count === 0) {
			container.style.display = 'none'
			if (hr) hr.style.display = 'none'
			return
		}
		container.style.display = 'flex'
		if (hr) hr.style.display = 'block'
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
	_updateSystemRow(rowElements, system) {
		const { name, avg, max, details } = system
		const { container, name: nameEl, avg: avgEl, max: maxEl, detailRows } = rowElements
		const isBreaching = max >= BREACHING_THRESHOLD_MS
		const isPinned = this.pinnedSystems.has(name)
		const isExpanded = this.expandedSystems.has(name)
		container.dataset.systemName = name
		container.title = `${name} (L-Click to expand, R-Click to ${isPinned ? 'unpin' : 'pin'})`
		container.classList.toggle('pinned', isPinned)
		container.classList.toggle('breaching', isBreaching)
		nameEl.textContent = name
		avgEl.textContent = avg.toFixed(3)
		maxEl.textContent = max.toFixed(3)
		this._updateDetailRow(detailRows.update, 'Update', details.update, isExpanded)
		this._updateDetailRow(detailRows.schedule, 'Schedule', details.schedule, isExpanded)
		this._updateDetailRow(detailRows.process, 'Process', details.process, isExpanded)
	}
	_updateDetailRow(detailRow, label, value, isExpanded) {
		if (value.avg > 0 && isExpanded) {
			detailRow.container.style.display = 'flex'
			detailRow.avg.textContent = value.avg.toFixed(3)
			detailRow.max.textContent = value.max.toFixed(3)
		} else {
			detailRow.container.style.display = 'none'
		}
	}
	_renderSystemsList(systemsStats) {
		if (!this.systemsListBody) return
		const { pinned, unpinnedToDisplay } = this._getDisplayedSystems(systemsStats)
		this._reconcileSystemRows(pinned, unpinnedToDisplay)
	}
	/**
	 * Filters and sorts all system stats into pinned and unpinned lists for display.
	 * @param {object} systemsStats - The raw stats object for all systems.
	 * @returns {{pinned: object[], unpinnedToDisplay: object[]}}
	 * @private
	 */
	_getDisplayedSystems(systemsStats) {
		const allSystems = Object.entries(systemsStats).map(([name, data]) => ({
			name,
			avg: data.avg,
			max: data.max,
			details: data.details,
		}))
		const pinned = []
		const unpinned = []
		for (const system of allSystems) {
			if (this.pinnedSystems.has(system.name)) {
				pinned.push(system)
			} else {
				unpinned.push(system)
			}
		}
		pinned.sort((a, b) => a.name.localeCompare(b.name))
		let unpinnedToDisplay
		const shouldUpdateList = this.listUpdateAccumulator >= LIST_REFRESH_INTERVAL_S
		if (shouldUpdateList) {
			this.listUpdateAccumulator -= LIST_REFRESH_INTERVAL_S
			unpinned.sort((a, b) => b.avg - a.avg)
			unpinnedToDisplay = unpinned.slice(0, TOP_TASKS_COUNT)
			this.topUnpinnedSystems = unpinnedToDisplay.map(s => s.name)
		} else {
			const currentUnpinnedStatsMap = new Map(unpinned.map(s => [s.name, s]))
			unpinnedToDisplay = this.topUnpinnedSystems
				.filter(name => !this.pinnedSystems.has(name))
				.map(name => {
					const stats = currentUnpinnedStatsMap.get(name)
					return (
						stats || {
							name,
							avg: 0,
							max: 0,
							details: {
								update: { avg: 0, max: 0 },
								schedule: { avg: 0, max: 0 },
							},
							process: { avg: 0, max: 0 },
						}
					)
				})
		}
		return { pinned, unpinnedToDisplay }
	}
	/**
	 * Updates the DOM to reflect the desired list of systems.
	 * @param {object[]} pinned - Array of pinned systems to display.
	 * @param {object[]} unpinnedToDisplay - Array of top unpinned systems to display.
	 * @private
	 */
	_reconcileSystemRows(pinned, unpinnedToDisplay) {
		const displayedSystems = [...pinned, ...unpinnedToDisplay]
		const activeSystemNames = new Set(displayedSystems.map(s => s.name))
		for (const system of displayedSystems) {
			let row = this.systemRowElements.get(system.name)
			if (!row) {
				row = this._createSystemRow()
				this.systemRowElements.set(system.name, row)
			}
			this._updateSystemRow(row, system)
		}
		for (const [name, row] of this.systemRowElements.entries()) {
			if (!activeSystemNames.has(name)) {
				row.container.remove()
				row.detailRows.update.container.remove()
				row.detailRows.schedule.container.remove()
				row.detailRows.process.container.remove()
				this.systemRowElements.delete(name)
			}
		}
		const body = this.systemsListBody
		const desiredNodes = []
		const addSystemNodes = system => {
			const row = this.systemRowElements.get(system.name)
			desiredNodes.push(
				row.container,
				row.detailRows.update.container,
				row.detailRows.schedule.container,
				row.detailRows.process.container,
			)
		}
		pinned.forEach(addSystemNodes)
		if (pinned.length > 0 && unpinnedToDisplay.length > 0) {
			this.pinnedSeparator.style.display = 'block'
			desiredNodes.push(this.pinnedSeparator)
		} else {
			this.pinnedSeparator.style.display = 'none'
		}
		unpinnedToDisplay.forEach(addSystemNodes)
		let currentElement = body.firstChild
		desiredNodes.forEach(node => {
			if (currentElement === node) {
				currentElement = currentElement.nextSibling
			} else {
				body.insertBefore(node, currentElement)
			}
		})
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
			container.style.display = 'none'
			hr.style.display = 'none'
			return
		}
		const isBreaching = totalFrameTimeStats.max >= FRAME_TIME_WARNING_THRESHOLD_MS
		container.style.display = 'flex'
		hr.style.display = 'block'
		container.classList.toggle('breaching', isBreaching)
		avg.textContent = totalFrameTimeStats.avg.toFixed(3)
		max.textContent = totalFrameTimeStats.max.toFixed(3)
	}
	_createPanel() {
		this.panel = this._createStyledElement('div', {
			position: 'absolute',
			left: '10px',
			top: '10px',
			padding: '10px',
			width: '280px',
			backgroundColor: 'rgba(0, 0, 0, 0.6)',
			color: 'white',
			fontFamily: 'Consolas, "Courier New", monospace',
			fontSize: '13px',
			lineHeight: '1.4',
			zIndex: '100',
			border: '1px solid #444',
			borderRadius: '4px',
		})
		this.panel.id = 'performance-monitor'
		this._injectStyles()
		this.panel.appendChild(
			this._createStyledElement(
				'div',
				{
					fontWeight: 'bold',
					fontSize: '16px',
					textAlign: 'center',
					marginBottom: '10px',
					borderBottom: '1px solid #444',
					paddingBottom: '5px',
				},
				'Performance Monitor',
			),
		)
		// Renderer Section
		const rHr = this._createStyledElement('hr', {
			borderColor: '#444',
			marginTop: '10px',
			marginBottom: '5px',
			display: 'none',
		})
		const rRow = this._createRowElements('<strong>Render</strong>')
		rRow.container.classList.add('system-row')
		rRow.container.title = 'Render'
		rRow.container.style.display = 'none'
		this.rendererElements = { ...rRow, hr: rHr }
		// Command Buffer Section
		const cbHr = this._createStyledElement('hr', {
			borderColor: '#444',
			marginTop: '10px',
			marginBottom: '5px',
			display: 'none',
		})
		const cbRow = this._createRowElements('<strong>Entity Command Buffer</strong>')
		cbRow.container.classList.add('system-row')
		cbRow.container.title = 'Entity Command Buffer'
		cbRow.container.style.display = 'none'
		this.commandBufferElements = { ...cbRow, hr: cbHr }
		// Summary Section
		const sHr = this._createStyledElement('hr', {
			borderColor: '#444',
			marginTop: '10px',
			marginBottom: '5px',
			display: 'none',
		})
		const sRow = this._createRowElements('<strong>Total</strong>', true)
		sRow.container.classList.add('system-row')
		sRow.container.title = 'Total Frame Time (Sum of Averages)'
		sRow.container.style.display = 'none'
		this.summaryElements = { ...sRow, hr: sHr }
		this._createSystemsListContainer()
		this.panel.append(this.rendererElements.hr, this.rendererElements.container)
		this.panel.append(this.commandBufferElements.hr, this.commandBufferElements.container)
		this.panel.append(this.summaryElements.hr, this.summaryElements.container)
		document.body.appendChild(this.panel)
	}
	_createSystemsListContainer() {
		const systemsListContainer = document.createElement('div')
		systemsListContainer.addEventListener('click', event => {
			event.preventDefault()
			const row = event.target.closest('[data-system-name]')
			if (row) {
				const systemName = row.dataset.systemName
				if (this.expandedSystems.has(systemName)) {
					this.expandedSystems.delete(systemName)
				} else {
					this.expandedSystems.add(systemName)
				}
				if (this.lastProcessedStats) {
					this._renderSystemsList(this.lastProcessedStats)
				}
			}
		})
		systemsListContainer.addEventListener('contextmenu', event => {
			event.preventDefault()
			const row = event.target.closest('[data-system-name]')
			if (row) {
				const systemName = row.dataset.systemName
				if (this.pinnedSystems.has(systemName)) {
					this.unpin(systemName)
				} else {
					this.pin(systemName)
				}
			}
		})
		const header = this._createStyledElement('div', {
			display: 'flex',
			justifyContent: 'space-between',
			gap: '10px',
			paddingBottom: '5px',
			fontWeight: 'bold',
			borderBottom: '1px solid #555',
			marginBottom: '5px',
		})
		const nameHeader = this._createStyledElement('span', { flex: 2, textAlign: 'left' }, 'Task')
		const avgHeader = this._createStyledElement('span', { flex: 1, textAlign: 'right' }, 'Avg')
		const maxHeader = this._createStyledElement('span', { flex: 1, textAlign: 'right' }, 'Max')
		header.append(nameHeader, avgHeader, maxHeader)
		this.systemsListBody = document.createElement('div')
		this.pinnedSeparator = this._createStyledElement('hr', {
			borderColor: '#555',
			margin: '5px 0',
			borderStyle: 'dashed',
			display: 'none',
		})
		systemsListContainer.append(header, this.systemsListBody)
		this.panel.appendChild(systemsListContainer)
	}
	_createSystemRow() {
		const container = this._createStyledElement('div', {
			display: 'flex',
			justifyContent: 'space-between',
			alignItems: 'center',
			gap: '10px',
			cursor: 'pointer',
			padding: '1px 2px',
			borderRadius: '2px',
		})
		container.classList.add('system-row')
		const name = this._createStyledElement('span', {
			flex: 2,
			textAlign: 'left',
			whiteSpace: 'nowrap',
			overflow: 'hidden',
			textOverflow: 'ellipsis',
		})
		const avg = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		const max = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		container.append(name, avg, max)
		const detailRows = {
			update: this._createDetailRowElements('Update'),
			schedule: this._createDetailRowElements('Schedule'),
			process: this._createDetailRowElements('Process'),
		}
		return { container, name, avg, max, detailRows }
	}
	_createRowElements(labelText, isBold = false) {
		const container = this._createStyledElement('div', {
			display: 'flex',
			justifyContent: 'space-between',
			alignItems: 'center',
			gap: '10px',
			fontWeight: isBold ? 'bold' : 'normal',
		})
		const name = this._createStyledElement('span', { flex: 2, textAlign: 'left' })
		name.innerHTML = labelText
		const avg = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		const max = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		container.append(name, avg, max)
		return { container, name, avg, max }
	}
	_createDetailRowElements(labelText) {
		const container = this._createStyledElement('div', {
			display: 'none',
			justifyContent: 'space-between',
			alignItems: 'center',
			gap: '10px',
			padding: '1px 2px 1px 20px',
			fontStyle: 'italic',
			color: '#ccc',
		})
		container.classList.add('detail-row')
		const name = this._createStyledElement('span', { flex: 2, textAlign: 'left' })
		name.innerHTML = labelText
		const avg = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		const max = this._createStyledElement('span', { flex: 1, textAlign: 'right' })
		container.append(name, avg, max)
		return { container, name, avg, max }
	}
	_createStyledElement(tag, styles, textContent = '') {
		const el = document.createElement(tag)
		Object.assign(el.style, styles)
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
		this.rendererElements = null
		this.commandBufferElements = null
		this.summaryElements = null
		this.systemRowElements?.clear()
		this.systemRowElements = null
		this.pinnedSeparator = null
		this.pinnedSystems.clear()
		this.expandedSystems.clear()
		this.history = {}
		this.untrackedSystems.clear()
		this.trackedTimingKeys.length = 0
		this.taskIsKernel.clear()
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
