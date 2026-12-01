import { TASK_TYPE, TASK_FREQUENCY, MAX_TASKS } from './TaskLayout.js'
import { kernelRegistry } from './KernelRegistry.js'

/**
 * Normalizes a reads/writes input into a plain array of IDs.
 * Accepts undefined/null (-> []), a single number, an array, or a Set.
 */
function normalizeIdArray(input) {
	if (input === undefined || input === null) return []
	if (typeof input === 'number') return [input]
	if (typeof input === 'string') return [input]
	if (Array.isArray(input)) return input.slice()
	if (input instanceof Set) return Array.from(input)
	return []
}

/**
 * TaskRegistry manages registration, storage, and lookup of all engine tasks.
 * Provides O(1) array access by taskId and fast string-name lookup.
 *
 * Tasks are the single, universal unit of work. A task is 1:1 with its kernel
 * (for KERNEL tasks), so its context is flat (taskContexts[taskId]) rather than
 * the old two-level [systemId][kernelId] map.
 */
class TaskRegistry {
	constructor() {
		this.nextTaskId = 1 // Start at 1. 0 is sentinel / unassigned.
		this.taskNameToId = new Map()
		this.idToTaskName = new Map()

		// Flat dense array of task descriptor objects indexed by taskId.
		this.tasks = new Array(MAX_TASKS)

		// Grouped task ID lists by frequency bucket for fast group dispatch.
		this.tasksByFrequency = {
			init: [],
			logic: [],
			'pre-render': [],
			'render': [],
			timed: new Map(), // Map<frequencyNumber, taskId[]>
		}

		// Partitioners grouped by frequency for rapid pre-pass execution.
		this.partitionersByFrequency = {
			logic: [],
			'pre-render': [],
			'render': [],
			timed: new Map(),
		}
	}

	/**
	 * Registers (or overwrites) a task. Returns its numeric taskId.
	 * @param {object} config
	 */
	registerTask(config) {
		if (!config || typeof config !== 'object') {
			throw new Error('[TaskRegistry] registerTask requires a config object.')
		}

		const name = config.name
		if (!name || typeof name !== 'string') {
			throw new Error('[TaskRegistry] registerTask requires a non-empty string "name".')
		}

		const existingId = this.taskNameToId.get(name)
		if (existingId !== undefined) {
			// Task names are globally unique. A duplicate is a programming error.
			// We warn and keep the first registration rather than crashing, so the
			// engine keeps running while the developer is alerted to the conflict.
			console.warn(`[TaskRegistry] Task "${name}" is already registered with ID ${existingId}. Duplicate registration ignored.`)
			return existingId
		}

		if (this.nextTaskId >= MAX_TASKS) {
			throw new Error(`[TaskRegistry] Exceeded MAX_TASKS (${this.nextTaskId}/${MAX_TASKS}).`)
		}

		const taskId = this.nextTaskId++
		this.taskNameToId.set(name, taskId)
		this.idToTaskName.set(taskId, name)

		this._populateTask(taskId, config)
		this._indexTaskFrequency(taskId)

		return taskId
	}

	_populateTask(taskId, config) {
		// --- Resolve type ---
		let type = TASK_TYPE.MAIN_THREAD
		if (typeof config.type === 'number') {
			type = config.type
		} else if (typeof config.type === 'string') {
			const t = config.type.toLowerCase()
			if (t === 'partitioner') type = TASK_TYPE.PARTITIONER
			else if (t === 'kernel') type = TASK_TYPE.KERNEL
			else if (t === 'main_thread' || t === 'main') type = TASK_TYPE.MAIN_THREAD
			else throw new Error(`[TaskRegistry] Unknown task type "${config.type}" for task "${config.name}".`)
		} else if (config.kernel !== undefined) {
			type = TASK_TYPE.KERNEL
		}

		// --- Resolve frequency ---
		let frequency = config.frequency ?? TASK_FREQUENCY.LOGIC
		if (typeof frequency === 'string') {
			frequency = frequency.toLowerCase()
			// A numeric frequency (N-per-second, "timed") may arrive as a number or as a
			// numeric string (e.g. '1', '10'). Registration is one-time (not a hot path),
			// so coerce numeric strings to numbers here; named buckets stay strings and
			// non-numeric garbage falls through to the fail-fast below.
			const numericFrequency = Number(frequency)
			if (frequency !== '' && !Number.isNaN(numericFrequency)) frequency = numericFrequency
		}

		// --- Resolve function / kernel ---
		let fn = config.function || null
		let kernelId = 0
		if (type === TASK_TYPE.KERNEL) {
			// The kernel handle (function reference or numeric id) is stored for late
			// resolution; kernelId is resolved now if possible, else in finalize().
			const handle = config.kernel !== undefined ? config.kernel : config.kernelId
			const resolved = kernelRegistry.getKernelId(handle)
			kernelId = resolved === undefined ? 0 : resolved
		} else if (type === TASK_TYPE.MAIN_THREAD || type === TASK_TYPE.PARTITIONER) {
			if (typeof fn !== 'function') {
				throw new Error(`[TaskRegistry] Task "${config.name}" of type ${type} must provide a "function".`)
			}
		}

		// --- Validate context (must be a plain, function-free object) ---
		const context = config.context || null
		if (context !== null) {
			if (typeof context !== 'object' || Array.isArray(context)) {
				throw new Error(`[TaskRegistry] Task "${config.name}" context must be a plain object.`)
			}
			for (const key in context) {
				if (typeof context[key] === 'function') {
					throw new Error(`[TaskRegistry] Task "${config.name}" context property "${key}" is a function; contexts must be serializable data.`)
				}
			}
		}

		this.tasks[taskId] = {
			id: taskId,
			name: config.name,
			type,
			frequency,
			function: fn,
			kernel: config.kernel ?? null, // handle, for late resolution
			kernelId,
			context,
			reads: normalizeIdArray(config.reads),
			writes: normalizeIdArray(config.writes),
		}
	}

	_indexTaskFrequency(taskId) {
		const task = this.tasks[taskId]
		if (!task) return

		const freq = task.frequency
		const isPartitioner = task.type === TASK_TYPE.PARTITIONER

		if (typeof freq === 'number') {
			if (!this.tasksByFrequency.timed.has(freq)) this.tasksByFrequency.timed.set(freq, [])
			this.tasksByFrequency.timed.get(freq).push(taskId)
			if (isPartitioner) {
				if (!this.partitionersByFrequency.timed.has(freq)) this.partitionersByFrequency.timed.set(freq, [])
				this.partitionersByFrequency.timed.get(freq).push(taskId)
			}
			return
		}

		const bucket = this.tasksByFrequency[freq]
		if (!bucket) {
			throw new Error(`[TaskRegistry] Unknown frequency "${freq}" for task "${task.name}".`)
		}
		bucket.push(taskId)
		if (isPartitioner && this.partitionersByFrequency[freq]) {
			this.partitionersByFrequency[freq].push(taskId)
		}
	}

	/**
	 * Resolves any KERNEL task whose kernelId is still 0 (kernel modules were not
	 * yet registered when the task was defined). Call once after all task + kernel
	 * modules have been loaded.
	 */
	finalize() {
		for (let id = 1; id < this.nextTaskId; id++) {
			const task = this.tasks[id]
			if (!task) continue
			if (task.type === TASK_TYPE.KERNEL && task.kernelId === 0 && task.kernel != null) {
				const resolved = kernelRegistry.getKernelId(task.kernel)
				if (resolved !== undefined) task.kernelId = resolved
			}
		}
	}

	getTaskId(name) {
		return this.taskNameToId.get(name)
	}

	getTask(taskId) {
		return this.tasks[taskId]
	}

	getTaskByName(name) {
		const id = this.taskNameToId.get(name)
		return id !== undefined ? this.tasks[id] : undefined
	}

	getTaskIdsForFrequency(frequency) {
		if (typeof frequency === 'number') return this.tasksByFrequency.timed.get(frequency) || []
		return this.tasksByFrequency[frequency] || []
	}

	getPartitionersForFrequency(frequency) {
		if (typeof frequency === 'number') return this.partitionersByFrequency.timed.get(frequency) || []
		return this.partitionersByFrequency[frequency] || []
	}

	/**
	 * Builds the flat, worker-shipable context map: { [taskId]: contextObject }.
	 * Only KERNEL tasks carry context that must reach workers.
	 */
	buildTaskContexts() {
		const contexts = {}
		for (let id = 1; id < this.nextTaskId; id++) {
			const task = this.tasks[id]
			if (!task || task.context == null) continue
			contexts[id] = task.context
		}
		return contexts
	}

	unregisterTask(taskId) {
		const task = this.tasks[taskId]
		if (!task) return

		this.taskNameToId.delete(task.name)
		this.idToTaskName.delete(taskId)
		this.tasks[taskId] = undefined

		const removeFrom = arr => {
			const i = arr.indexOf(taskId)
			if (i !== -1) arr.splice(i, 1)
		}
		const freq = task.frequency
		if (typeof freq === 'number') {
			removeFrom(this.tasksByFrequency.timed.get(freq) || [])
			removeFrom(this.partitionersByFrequency.timed.get(freq) || [])
		} else {
			removeFrom(this.tasksByFrequency[freq] || [])
			removeFrom(this.partitionersByFrequency[freq] || [])
		}
	}

	clear() {
		this.nextTaskId = 1
		this.taskNameToId.clear()
		this.idToTaskName.clear()
		this.tasks.fill(undefined)

		this.tasksByFrequency.init.length = 0
		this.tasksByFrequency.logic.length = 0
		this.tasksByFrequency['pre-render'].length = 0
		this.tasksByFrequency['render'].length = 0
		this.tasksByFrequency.timed.clear()

		this.partitionersByFrequency.logic.length = 0
		this.partitionersByFrequency['pre-render'].length = 0
		this.partitionersByFrequency['render'].length = 0
		this.partitionersByFrequency.timed.clear()
	}
}

export const taskRegistry = new TaskRegistry()






