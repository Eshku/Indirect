import {
	JOB_STRIDE_IN_U32,
	JOB_AFFINITY_OFFSET,
	JOB_PAYLOAD_OFFSET,
	JOB_TASK_ID_OFFSET,
	JOB_KERNEL_ID_OFFSET,
	JOB_TYPE,
	JOB_AFFINITY,
	MAX_JOBS,
} from './JobLayout.js'
import { taskRegistry } from './TaskRegistry.js'

/**
 * TaskWriter is the high-speed, zero-allocation API for PARTITIONER tasks to emit
 * parallel kernel jobs directly into the Scheduler's pre-allocated jobsSAB.
 *
 * A partitioner task runs on the main thread during a frequency group's pre-pass.
 * It calls scheduleQuery/scheduleCustom to append KERNEL jobs; the Scheduler then
 * binds dependencies (via the TaskDependencyResolver) and dispatches them across
 * the work-stealing pool.
 *
 * This replaces the legacy JobWriter (whose schedule()-based system path is gone).
 */
export class TaskWriter {
	constructor() {
		this.jobsView = null
		this.jobCounter = 0
	}

	/**
	 * Resets the writer for a new frequency-group pre-pass.
	 * @param {object} context
	 * @param {Int32Array} context.jobsView - View over the jobs SAB.
	 * @param {number} context.jobCounter - Current job write offset.
	 */
	reset(context) {
		this.jobsView = context.jobsView
		this.jobCounter = context.jobCounter
	}

	/**
	 * Resolves the registered kernelId for a kernel task, failing fast if unknown.
	 * @param {number} kernelTaskId
	 * @returns {number}
	 */
	_resolveKernelId(kernelTaskId) {
		const task = taskRegistry.getTask(kernelTaskId)
		if (!task || !task.kernelId) {
			throw new Error(`[TaskWriter] kernel task ${kernelTaskId} has no resolved kernelId. Was taskRegistry.finalize() called after kernels loaded?`)
		}
		return task.kernelId
	}

	/**
	 * Schedules one kernel job for each chunk currently matching a query.
	 * Zero heap allocation during execution.
	 * @param {import('../QueryManager/Query.js').Query} query
	 * @param {number} kernelTaskId - Numeric taskId of the kernel task.
	 */
	scheduleQuery(query, kernelTaskId) {
		const kernelId = this._resolveKernelId(kernelTaskId)
		const chunkIds = query.getChunks()
		const count = chunkIds.length
		const jobsView = this.jobsView

		for (let i = 0; i < count; i++) {
			if (this.jobCounter >= MAX_JOBS) {
				console.warn(`[TaskWriter] Exceeded MAX_JOBS (${this.jobCounter}/${MAX_JOBS}) while scheduling task ${kernelTaskId}. Dropping remaining chunk jobs.`)
				break
			}

			const jobId = this.jobCounter
			const jobOffset = jobId * JOB_STRIDE_IN_U32
			const chunkId = chunkIds[i]

			jobsView[jobOffset + JOB_AFFINITY_OFFSET] = JOB_AFFINITY.ANY_THREAD
			jobsView[jobOffset + JOB_PAYLOAD_OFFSET] = (JOB_TYPE.KERNEL << 24) | chunkId
			jobsView[jobOffset + JOB_TASK_ID_OFFSET] = kernelTaskId
			jobsView[jobOffset + JOB_KERNEL_ID_OFFSET] = kernelId

			this.jobCounter++
		}
	}

	/**
	 * Schedules a single custom kernel job with an arbitrary 24-bit integer payload.
	 * @param {number} kernelTaskId - Numeric taskId of the kernel task.
	 * @param {number} [payload=0] - 24-bit integer payload.
	 */
	scheduleCustom(kernelTaskId, payload = 0) {
		if (this.jobCounter >= MAX_JOBS) {
			console.warn(`[TaskWriter] Exceeded MAX_JOBS (${this.jobCounter}/${MAX_JOBS}). Dropping custom job for task ${kernelTaskId}.`)
			return
		}

		const kernelId = this._resolveKernelId(kernelTaskId)
		const jobId = this.jobCounter
		const jobOffset = jobId * JOB_STRIDE_IN_U32
		const jobsView = this.jobsView

		jobsView[jobOffset + JOB_AFFINITY_OFFSET] = JOB_AFFINITY.ANY_THREAD
		jobsView[jobOffset + JOB_PAYLOAD_OFFSET] = (JOB_TYPE.KERNEL << 24) | (payload & 0x00ffffff)
		jobsView[jobOffset + JOB_TASK_ID_OFFSET] = kernelTaskId
		jobsView[jobOffset + JOB_KERNEL_ID_OFFSET] = kernelId

		this.jobCounter++
	}
}
