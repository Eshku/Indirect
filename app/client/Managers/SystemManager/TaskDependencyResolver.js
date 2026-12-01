import { taskRegistry } from './TaskRegistry.js'
import { taskOrdering } from './systemConfig.js'
import { engineConfig } from '../../../engineConfig.js'

/**
 * TaskDependencyResolver pre-computes the task-level dependency DAG for each
 * frequency group, so the Scheduler no longer re-derives read/write conflicts
 * across every chunk-job every frame.
 *
 * Edge policy (D7): edges come from ONLY two sources —
 *   1. Data-flow conflicts (RAW/WAW/WAR) derived from each task's reads/writes.
 *   2. Explicit control-flow edges declared in the taskOrdering manifest
 *      (systemConfig.js).
 * There are no hidden "everything-after-everything" hard-dependencies; absent a
 * conflict or an explicit edge, tasks run in parallel.
 *
 * Conflict rules preserved from the proven per-job resolver:
 *   - A writer orders after the previous writer (WAW) and after previous readers (WAR).
 *   - A reader orders after the previous writer (RAW).
 *   - Two readers of the same component do NOT conflict with each other.
 *
 * Cross-group `taskOrdering` targets are ignored here — ordering between frequency
 * groups is guaranteed by the loop's sequential group execution + barriers.
 */
class TaskDependencyResolver {
	constructor() {
		// Cache: frequencyKey -> { snapshot: string, prereqs: Map<taskId, number[]> }
		this.cache = new Map()
		// Track warning keys already emitted, to avoid repeating the same warning
		// on every frequency-group resolution.
		this._warnedKeys = new Set()
	}

	/**
	 * Returns the prerequisite task IDs for each task in a frequency group.
	 * Result is cached and only rebuilt when the group's task-id set changes.
	 * @param {string|number} frequency
	 * @returns {Map<number, number[]>} taskId -> deduped prerequisite taskIds
	 */
	getPrerequisitesForFrequency(frequency) {
		const taskIds = taskRegistry.getTaskIdsForFrequency(frequency)
		const key = String(frequency)
		const snapshot = taskIds.join(',')

		const cached = this.cache.get(key)
		if (cached && cached.snapshot === snapshot) {
			return cached.prereqs
		}

		const prereqs = this._resolveGroup(taskIds)
		this.cache.set(key, { snapshot, prereqs })
		return prereqs
	}

	/**
	 * Invalidates all cached group DAGs. Call after tasks are registered/unregistered.
	 */
	invalidate() {
		this.cache.clear()
	}

	/**
	 * Computes the prerequisite map for an explicit set of task IDs.
	 * @param {number[]} taskIds
	 * @returns {Map<number, number[]>}
	 */
	_resolveGroup(taskIds) {
		const inGroup = new Set(taskIds)
		// Deterministic resolution order: ascending taskId (== registration order).
		// redundant, but might be useful for some future dynamic stuffs.
		const ordered = taskIds.slice().sort((a, b) => a - b)

		const prereqs = new Map() // taskId -> Set<prereqTaskId>
		for (const id of ordered) prereqs.set(id, new Set())

		const lastWriter = new Map() // componentId -> taskId
		const lastReaders = new Map() // componentId -> taskId[]

		const addEdge = (prereqId, dependentId) => {
			if (prereqId === dependentId) return
			if (!inGroup.has(prereqId) || !inGroup.has(dependentId)) return
			prereqs.get(dependentId).add(prereqId)
		}

		for (const taskId of ordered) {
			const task = taskRegistry.getTask(taskId)
			if (!task) continue

			// --- 1. Data-flow edges ---
			for (const comp of task.writes) {
				const w = lastWriter.get(comp)
				if (w !== undefined) addEdge(w, taskId) // WAW
				const readers = lastReaders.get(comp)
				if (readers) for (const r of readers) addEdge(r, taskId) // WAR
				lastWriter.set(comp, taskId)
				lastReaders.set(comp, [])
			}
			for (const comp of task.reads) {
				const w = lastWriter.get(comp)
				if (w !== undefined) addEdge(w, taskId) // RAW
				if (!lastReaders.has(comp)) lastReaders.set(comp, [])
				lastReaders.get(comp).push(taskId)
			}
		}

		// --- 2. Control-flow edges from taskOrdering manifest (systemConfig.js) ---
		// Each entry is a chain of steps. A step is either a single task name
		// (serial) or an array of task names that run in parallel.
		// Every task in step k is ordered before every task in step k+1
		// (complete bipartite). No edges within a step -> those tasks run in parallel.
		// Frequencies are looked up from the task registry. Cross-group edges
		// emit a warning but are not enforced — group ordering is guaranteed by
		// the sequential loop + barriers.
		for (const chain of taskOrdering) {
			// Normalize each chain element into a step (array of task names).
			const steps = []
			for (let i = 0; i < chain.length; i++) {
				const item = chain[i]
				steps.push(Array.isArray(item) ? item : [item])
			}

			for (let k = 0; k < steps.length - 1; k++) {
				const prereqStep = steps[k]
				const dependentStep = steps[k + 1]

				for (const prereqName of prereqStep) {
					for (const dependentName of dependentStep) {
						// Resolve both names independently so a missing prereq doesn't
						// prevent us from warning about (or checking) its dependent.
						let prereqId = taskRegistry.getTaskId(prereqName)
						let dependentId = taskRegistry.getTaskId(dependentName)

						if (prereqId === undefined) {
							if (engineConfig.warnOnMissingTaskOrdering && !this._warnedKeys.has(prereqName)) {
								this._warnedKeys.add(prereqName)
								console.warn(`[TaskDependencyResolver] taskOrdering: "${prereqName}" is not a registered task. Skipping edge.`)
							}
						}
						if (dependentId === undefined) {
							if (engineConfig.warnOnMissingTaskOrdering && !this._warnedKeys.has(dependentName)) {
								this._warnedKeys.add(dependentName)
								console.warn(`[TaskDependencyResolver] taskOrdering: "${dependentName}" is not a registered task. Skipping edge.`)
							}
						}

						// Only add the edge if both ends exist.
						if (prereqId === undefined || dependentId === undefined) continue

						const prereqTask = taskRegistry.getTask(prereqId)
						const dependentTask = taskRegistry.getTask(dependentId)

						if (prereqTask && dependentTask && prereqTask.frequency !== dependentTask.frequency) {
							const crossGroupKey = `${prereqName}->${dependentName}`
							if (engineConfig.warnOnMissingTaskOrdering && !this._warnedKeys.has(crossGroupKey)) {
								this._warnedKeys.add(crossGroupKey)
								console.warn(
									`[TaskDependencyResolver] taskOrdering: cross-group edge "${prereqName}" (${prereqTask.frequency}) -> "${dependentName}" (${dependentTask.frequency}). Edge not enforced across frequency groups.`,
								)
							}
							continue
						}

						addEdge(prereqId, dependentId)
					}
				}
			}
		}

		// --- 3. Cycle detection (Kahn) ---
		this._detectCycle(ordered, prereqs)

		// Convert Sets to arrays for the Scheduler.
		const result = new Map()
		for (const [id, set] of prereqs) result.set(id, Array.from(set))
		return result
	}

	_detectCycle(taskIds, prereqs) {
		const inDegree = new Map()
		const dependents = new Map() // prereqId -> dependentId[]
		for (const id of taskIds) {
			inDegree.set(id, prereqs.get(id).size)
			if (!dependents.has(id)) dependents.set(id, [])
		}
		for (const [id, set] of prereqs) {
			for (const prereqId of set) {
				if (!dependents.has(prereqId)) dependents.set(prereqId, [])
				dependents.get(prereqId).push(id)
			}
		}

		const queue = []
		for (const [id, deg] of inDegree) if (deg === 0) queue.push(id)

		let visited = 0
		while (queue.length > 0) {
			const id = queue.shift()
			visited++
			for (const dep of dependents.get(id) || []) {
				const d = inDegree.get(dep) - 1
				inDegree.set(dep, d)
				if (d === 0) queue.push(dep)
			}
		}

		if (visited < taskIds.length) {
			const cyclic = taskIds
				.filter(id => inDegree.get(id) > 0)
				.map(id => taskRegistry.getTask(id)?.name || id)
			throw new Error(`[TaskDependencyResolver] Circular dependency among tasks: ${cyclic.join(' -> ')}`)
		}
	}
}

export const taskDependencyResolver = new TaskDependencyResolver()
