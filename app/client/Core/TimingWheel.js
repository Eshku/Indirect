/**
 * TimingWheel — opt-in O(1) bucketed timer scheduler for high-count timer systems.
 *
 * A circular bucket array. Each timer is hashed to bucket `floor(expiresAt / bucketRange) % numBuckets`.
 * Each tick scans elapsed buckets up to `now` and returns due timers (expiresAt <= now).
 *
 * TimingWheel is intentionally generic: it stores only u32 handles (payload references)
 * into a caller-owned external data store. The caller maintains whatever typed storage
 * they need for the timer payload (e.g., BigInt64Array for entity IDs, Float32Array for
 * cooldown values, Uint16Array for component type IDs). `tick()` returns slot handles;
 * the caller indexes into their own store to interpret the payload.
 *
 * All wheel storage is pre-allocated typed arrays (SoA). Zero allocation on the hot `tick`
 * path. Insert/cancel are O(1) via doubly-linked bucket lists and a free list.
 * Tick is O(buckets scanned + entries inspected in those buckets), not O(total active timers).
 * Entries that are not due can still be inspected when they share a bucket with earlier-expiring
 * timers (long-duration timers spanning multiple wheel rotations).
 *
 * Two distinct identifiers are used throughout:
 *   - payloadHandle: opaque u32 reference into caller-owned external storage. Owned by caller.
 *   - slot: internal wheel allocation index (0 .. maxTimers-1). Owned by TimingWheel.
 *
 * Stale entries: callers must call cancel(slot) when a timer is reset or cancelled before expiry.
 * If cancel is not called, the old slot lingers until its bucket is scanned; callers should validate
 * the slot handle before acting on a due timer.
 *
 * Integration contract:
 *   - TimingWheel stores opaque u32 payloadHandles into caller-owned storage.
 *   - Callers are responsible for cancelling timers when their associated data becomes invalid.
 *   - Callers must validate returned handles before acting on them.
 *   - Store the returned wheel slot in caller-owned storage if O(1) cancellation is required.
 *   - Slot handles are subject to ABA: a recycled slot may be reassigned to a different payload.
 *     Do not hold slot handles across frames without re-validating them.
 *   - `insert()` and `tick()` must not interleave. They are called from different points in
 *     the single-threaded execution flow (systems vs. scheduler), so this is guaranteed by
 *     the execution model. Do not call `insert()` from inside a `tick()` callback.
 *   - Multi-rotation timers (expiry beyond numBuckets * bucketRange) work correctly:
 *     `expiresAts[slot] <= now` is checked during `tick()`, so timers fire only when
 *     actually due regardless of how many wheel rotations have passed.
 *
 * Order guarantees:
 *   - Within the same bucket — LIFO (last inserted, first fired). Head-insertion
 *     linked lists mean the most recently inserted timer in a bucket fires first.
 *     Do not rely on insertion order within a bucket.
 *   - Across different buckets — chronological by expiry time. Buckets are scanned
 *     in order from lastTick+1 to targetTick, so earlier-expiring timers fire first.
 *   - First tick exception — not strictly chronological. All buckets are scanned
 *     starting from targetBucket and wrapping around.
 *   - Cancel mid-iteration is safe — next slot is cached before cancel(), so
 *     traversal continues correctly when cancel() removes the current slot.
 *   - Insertion time never overrides expiry time: a timer inserted later but
 *     expiring earlier fires first.
 */
export class TimingWheel {
	/**
	 * Creates a new TimingWheel instance.
	 *
	 * @param {Object} [options] Configuration options.
	 *   - numBuckets: number of circular buckets. More buckets = finer expiry resolution but more
	 *     buckets to scan on large time jumps. Default 600.
	 *   - bucketRange: seconds per bucket. Finest resolvable granularity. Default 0.1s.
	 *   - maxTimers: maximum concurrent timers. Pre-allocates per-slot storage. Default 4096.
	 *   - Wheel horizon = numBuckets * bucketRange. With defaults (600 × 0.1s), horizon = 60s.
	 *     A horizon larger than your timers does NOT hurt per-tick performance: on a normal tick,
	 *     exactly 1 bucket is scanned regardless of horizon size. Set the horizon to cover your
	 *     longest common timer; timers shorter than it are unaffected. Timers longer than the
	 *     horizon wrap across rotations and are re-inspected every rotation until expiry.
	 *
	 *   TimingWheel is NOT a module-level singleton. Each system that needs a wheel should
	 *   instantiate its own with config tuned to its timer lengths. A shared singleton would
	 *   couple unrelated timer systems together (one system filling the wheel affects another).
	 *
	 *  When System A needs to write timer and system B needs to read it - better to create it elsewhere.
	 *
	 * Example:
	 *   const wheel = new TimingWheel({ numBuckets: 600, bucketRange: 0.1, maxTimers: 4096 })
	 *   const slot = wheel.insert(myHandle, now + 5.0)
	 *   const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
	 */
	constructor({ numBuckets = 600, bucketRange = 0.1, maxTimers = 4096 } = {}) {
		if (!Number.isInteger(numBuckets) || numBuckets <= 0) {
			throw new RangeError('TimingWheel: numBuckets must be a positive integer')
		}
		if (!Number.isFinite(bucketRange) || bucketRange <= 0) {
			throw new RangeError('TimingWheel: bucketRange must be a positive finite number')
		}
		if (!Number.isInteger(maxTimers) || maxTimers <= 0) {
			throw new RangeError('TimingWheel: maxTimers must be a positive integer')
		}
		// Internal linked-list indices and bucket array use Int32Array with -1 as sentinel.
		// Both must fit in a signed 31-bit range to avoid index overflow.
		if (numBuckets > 0x3fffffff) {
			throw new RangeError('TimingWheel: numBuckets must not exceed 1073741823 (2^30-1)')
		}
		if (maxTimers > 0x3fffffff) {
			throw new RangeError('TimingWheel: maxTimers must not exceed 1073741823 (2^30-1)')
		}

		this.numBuckets = numBuckets
		this.bucketRange = bucketRange
		this.maxTimers = maxTimers

		// u32 payload handles into caller-owned external data store.
		this.handles = new Uint32Array(maxTimers)
		this.expiresAts = new Float64Array(maxTimers)
		this.prev = new Int32Array(maxTimers)
		this.next = new Int32Array(maxTimers)
		this.bucketHeads = new Int32Array(numBuckets)
		this.active = new Uint8Array(maxTimers)

		// Which bucket each slot currently resides in (set at insert, used by cancel).
		// Needed because overdue insertions go into the current bucket regardless of
		// their actual expiry bucket, so bucket can't be recalculated from expiresAt.
		this.bucketIndices = new Int32Array(maxTimers)

		// Free list for slot reuse
		this.freeList = new Int32Array(maxTimers)
		this.freeHead = 0

		for (let i = 0; i < numBuckets; i++) {
			this.bucketHeads[i] = -1
		}
		for (let i = 0; i < maxTimers; i++) {
			this.freeList[i] = i + 1 < maxTimers ? i + 1 : -1
		}

		// Absolute tick of last processed bucket (-1 = never ticked).
		this.lastTick = -1
		// Last `now` value passed to tick(), used to detect backwards time movement
		// even within the same targetTick bucket.
		this.lastNow = -1
	}

	/**
	 * Insert a timer into the wheel. Returns the slot index (slot) or -1 if full.
	 * Timers whose expiry is already at or before the current tick are inserted into
	 * the current bucket so they are caught on the next tick rather than stranded.
	 *
	 * @param {number} payloadHandle opaque u32 reference into caller-owned storage.
	 * @param {number} expiresAt absolute time when the timer expires (must be >= 0 and finite).
	 * @returns {number} slot index, or -1 if the wheel is full.
	 */
	insert(payloadHandle, expiresAt) {
		if (
			typeof payloadHandle !== 'number' ||
			!Number.isInteger(payloadHandle) ||
			payloadHandle < 0 ||
			payloadHandle > 0xffffffff
		) {
			throw new RangeError('TimingWheel.insert: payloadHandle must be a valid u32 (0 <= payloadHandle <= 4294967295)')
		}
		if (!Number.isFinite(expiresAt)) {
			throw new RangeError('TimingWheel.insert: expiresAt must be a finite number')
		}
		if (expiresAt < 0) {
			throw new RangeError('TimingWheel.insert: expiresAt must be nonnegative')
		}

		const expiryTick = Math.floor(expiresAt / this.bucketRange)
		if (!Number.isSafeInteger(expiryTick)) {
			throw new RangeError(`TimingWheel.insert: expiryTick ${expiryTick} exceeds safe integer precision`)
		}

		if (this.freeHead === -1) {
			return -1
		}

		const slot = this.freeHead
		this.freeHead = this.freeList[slot]

		this.handles[slot] = payloadHandle
		this.expiresAts[slot] = expiresAt
		this.active[slot] = 1

		let bucket
		if (this.lastTick !== -1 && expiryTick <= this.lastTick) {
			// Expiry is already at or before current time. Place into the current bucket
			// (lastTick % numBuckets) so tick() scans it on the next pass.
			bucket = this.lastTick % this.numBuckets
		} else {
			bucket = expiryTick % this.numBuckets
		}

		this.bucketIndices[slot] = bucket

		const oldHead = this.bucketHeads[bucket]
		this.next[slot] = oldHead
		this.prev[slot] = -1
		if (oldHead !== -1) {
			this.prev[oldHead] = slot
		}
		this.bucketHeads[bucket] = slot

		return slot
	}

	/**
	 * Cancel a timer by slot index. No-op if slot is invalid or already cancelled.
	 *
	 * @param {number} slot internal wheel slot index returned by insert().
	 */
	cancel(slot) {
		if (
			typeof slot !== 'number' ||
			!Number.isInteger(slot) ||
			slot < 0 ||
			slot >= this.maxTimers ||
			!this.active[slot]
		) {
			return
		}

		this.active[slot] = 0

		const bucket = this.bucketIndices[slot]
		const p = this.prev[slot]
		const n = this.next[slot]

		if (p === -1) {
			this.bucketHeads[bucket] = n
		} else {
			this.next[p] = n
		}
		if (n !== -1) {
			this.prev[n] = p
		}

		this.freeList[slot] = this.freeHead
		this.freeHead = slot
	}

	/**
	 * Scan all elapsed buckets up to `now` and return all due timers (expiresAt <= now).
	 * Caller provides pre-allocated output buffers.
	 *
	 * If `now` jumps ahead by multiple buckets (frame hiccup), every skipped bucket is
	 * scanned so no timer is stranded for a full wheel rotation. Multiple full rotations
	 * are bounded to at most numBuckets bucket scans.
	 *
	 * The scan always starts from `lastTick % numBuckets` so that timers inserted into
	 * the current bucket (overdue insertions) are not skipped.
	 *
	 * Output buffers must have length >= maxTimers and be of the correct typed-array type;
	 * otherwise a RangeError is thrown to avoid silently dropping timers or corrupting
	 * returned values (typed arrays ignore out-of-bounds writes).
	 *
	 * @param {number} now current absolute time (must be >= 0 and finite).
	 * @param {Uint32Array} outHandles output buffer for payload handles (caller-owned references).
	 * @param {Float64Array} outExpiresAts output buffer for expiry times.
	 * @param {Int32Array} outSlots output buffer for slot indices.
	 * @returns {number} count of due timers written to output buffers.
	 */
	tick(now, outHandles, outExpiresAts, outSlots) {
		if (!Number.isFinite(now)) {
			throw new RangeError('TimingWheel.tick: now must be a finite number')
		}
		if (now < 0) {
			throw new RangeError('TimingWheel.tick: now must be nonnegative')
		}
		if (now < this.lastNow) {
			throw new RangeError('TimingWheel.tick: time cannot move backwards')
		}

		if (
			!(outHandles instanceof Uint32Array) ||
			!(outExpiresAts instanceof Float64Array) ||
			!(outSlots instanceof Int32Array)
		) {
			throw new TypeError('TimingWheel.tick: output buffers must be Uint32Array, Float64Array, Int32Array respectively')
		}

		if (
			outHandles.length < this.maxTimers ||
			outExpiresAts.length < this.maxTimers ||
			outSlots.length < this.maxTimers
		) {
			throw new RangeError(`TimingWheel.tick: output buffers must have length >= maxTimers (${this.maxTimers})`)
		}

		const targetTick = Math.floor(now / this.bucketRange)
		if (!Number.isSafeInteger(targetTick)) {
			throw new RangeError(`TimingWheel.tick: targetTick ${targetTick} exceeds safe integer precision`)
		}
		const targetBucket = targetTick % this.numBuckets

		let bucket
		let bucketsToScan

		if (this.lastTick === -1) {
			// First tick: no known previous position. Scan the entire wheel so
			// timers inserted before the first tick are not missed.
			bucket = targetBucket
			bucketsToScan = this.numBuckets
		} else {
			const elapsedTicks = targetTick - this.lastTick
			if (elapsedTicks < 0) {
				throw new RangeError('TimingWheel.tick: time cannot move backwards')
			}
			if (elapsedTicks === 0) {
				// Same bucket as last tick: re-scan it to catch newly inserted timers.
				bucket = targetBucket
				bucketsToScan = 1
			} else {
				// Start from lastTick's bucket so overdue insertions (placed there by
				// insert()) are not skipped. Scan elapsedTicks + 1 buckets total.
				bucket = this.lastTick % this.numBuckets
				bucketsToScan = Math.min(elapsedTicks + 1, this.numBuckets)
			}
		}

		let count = 0
		for (let i = 0; i < bucketsToScan; i++) {
			let slot = this.bucketHeads[bucket]
			while (slot !== -1) {
				const nextSlot = this.next[slot]

				if (this.expiresAts[slot] <= now) {
					outHandles[count] = this.handles[slot]
					outExpiresAts[count] = this.expiresAts[slot]
					outSlots[count] = slot
					count++

					this.cancel(slot)
				}

				slot = nextSlot
			}
			bucket = (bucket + 1) % this.numBuckets
		}

		this.lastTick = targetTick
		this.lastNow = now
		return count
	}
}
