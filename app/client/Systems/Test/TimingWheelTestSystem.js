import { TimingWheel } from '@core/TimingWheel.js'
const ecs = await import('@core/ecs.js')

const { engine } = await import('@client/Engine.js')

const { testManager } = engine.getManagers()
const { describe, it, expect } = await import('@managers/TestManager/TestAPI.js')

const NUM_BUCKETS = 8
const BUCKET_RANGE = 1.0
const MAX_TIMERS = 16

ecs.registerTask({
	name: 'TimingWheelTest',
	frequency: 'init',
	type: 'main_thread',
	function: runTimingWheelTests,
})

async function runTimingWheelTests() {
	const outHandles = new Uint32Array(MAX_TIMERS)
	const outExpiresAts = new Float64Array(MAX_TIMERS)
	const outSlots = new Int32Array(MAX_TIMERS)

	describe('TimingWheel', () => {
		describe('Insert capacity', () => {
			it('returns sequential slots for valid inserts', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				for (let i = 0; i < MAX_TIMERS; i++) {
					expect(wheel.insert(i, 100)).toBe(i)
				}
			})

			it('returns -1 when wheel is full', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				for (let i = 0; i < MAX_TIMERS; i++) {
					wheel.insert(i, 100)
				}
				expect(wheel.insert(999, 100)).toBe(-1)
			})
		})

		describe('Basic firing', () => {
			it('does not fire before expiry', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 5)
				const count = wheel.tick(4, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(0)
			})

			it('fires at exactly expiry time', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 5)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('fires after expiry time', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 5)
				const count = wheel.tick(10, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('does not fire again after being consumed', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 5)
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				const count = wheel.tick(10, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(0)
			})
		})

		describe('Multiple timers', () => {
			it('fires all timers in the same bucket together', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 5)
				wheel.insert(11, 5)
				wheel.insert(12, 5)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(3)
				// Order within a bucket is not guaranteed (head-insertion linked list).
				// Verify all three handles fired, regardless of order.
				const fired = new Set()
				for (let i = 0; i < count; i++) {
					fired.add(outHandles[i])
				}
				expect(fired.has(10)).toBe(true)
				expect(fired.has(11)).toBe(true)
				expect(fired.has(12)).toBe(true)
			})

			it('fires only due timers, keeps future timers in list', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 3)
				wheel.insert(11, 7)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(10)

				// Future timer still fires later
				const count2 = wheel.tick(8, outHandles, outExpiresAts, outSlots)
				expect(count2).toBe(1)
				expect(outHandles[0]).toBe(11)
			})
		})

		describe('Bucket boundary', () => {
			it('timer at bucket boundary fires at correct tick', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Bucket 0 = ticks [0, 1), bucket 1 = ticks [1, 2), etc.
				// Expires at exactly bucket boundary tick 8 -> bucket 0 (wraps)
				wheel.insert(42, 8)
				const count = wheel.tick(8, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('timer in bucket 7 fires when time reaches tick 7', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 7)
				const count = wheel.tick(6, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(0)
				const count2 = wheel.tick(7, outHandles, outExpiresAts, outSlots)
				expect(count2).toBe(1)
				expect(outHandles[0]).toBe(42)
			})
		})

		describe('Time jump / frame hiccup', () => {
			it('fires timers in skipped buckets after time jump', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Insert timers in buckets 2, 4, 6
				wheel.insert(10, 2)
				wheel.insert(11, 4)
				wheel.insert(12, 6)
				// Jump from tick 0 to tick 7 - skips buckets 1-6
				const count = wheel.tick(7, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(3)
			})

			it('does not fire timers in buckets after current time', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 2)
				wheel.insert(11, 9) // bucket 1 (wraps after 8)
				// Jump to tick 5 - timer at bucket 1 (tick 9) should NOT fire yet
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1) // Only timer at tick 2 fires
				expect(outHandles[0]).toBe(10)
			})
		})

		describe('First tick', () => {
			it('scans all buckets on first tick, catching pre-inserted timers anywhere', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Insert timers in buckets 0 and 7 before first tick
				wheel.insert(10, 0)
				wheel.insert(11, 7)
				// First tick at tick 7 - should catch both
				const count = wheel.tick(7, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(2)
			})

			it('first tick at tick 0 catches timer in bucket 0', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(42, 0)
				const count = wheel.tick(0, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})
		})

		describe('Overdue insertion', () => {
			it('timer expiring in the past fires on next tick', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Advance wheel to tick 5
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				// Insert timer that already expired at tick 3
				wheel.insert(42, 3)
				// Next tick should catch it
				const count = wheel.tick(6, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('timer expiring at current tick fires on next tick', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				wheel.insert(42, 5)
				const count = wheel.tick(6, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})
		})

		describe('Cancel', () => {
			it('cancelled timer never fires', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const slot = wheel.insert(42, 10)
				wheel.cancel(slot)
				const count = wheel.tick(15, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(0)
			})

			it('cancel before insert does nothing', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Should not throw
				wheel.cancel(0)
				wheel.cancel(-1)
				wheel.cancel(MAX_TIMERS)
				wheel.cancel(1.5)
				wheel.cancel('abc')
				const count = wheel.tick(100, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(0)
			})

			it('cancelled slot can be reused', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const slot1 = wheel.insert(10, 100)
				wheel.cancel(slot1)
				const slot2 = wheel.insert(20, 100)
				expect(slot2).toBe(slot1)
			})
		})

		describe('Multi-rotation', () => {
			it('timer expiring beyond wheel horizon fires correctly', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Wheel horizon = 8 * 1.0 = 8 seconds
				// Expires at tick 20 (2.5 rotations), bucket 4
				wheel.insert(42, 20)
				const count = wheel.tick(20, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('timer expiring multiple rotations ahead fires at correct time', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 20)
				wheel.insert(11, 21)
				// Jump to tick 20 - only timer at 20 fires
				const count = wheel.tick(20, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(10)
				// Tick at 21 - timer at 21 fires
				const count2 = wheel.tick(21, outHandles, outExpiresAts, outSlots)
				expect(count2).toBe(1)
				expect(outHandles[0]).toBe(11)
			})
		})

		describe('Constructor validation', () => {
			it('throws on numBuckets <= 0', () => {
				expect(() => new TimingWheel({ numBuckets: 0 })).toThrow(RangeError)
				expect(() => new TimingWheel({ numBuckets: -1 })).toThrow(RangeError)
			})

			it('throws on bucketRange <= 0', () => {
				expect(() => new TimingWheel({ bucketRange: 0 })).toThrow(RangeError)
				expect(() => new TimingWheel({ bucketRange: -0.5 })).toThrow(RangeError)
			})

			it('throws on maxTimers <= 0', () => {
				expect(() => new TimingWheel({ maxTimers: 0 })).toThrow(RangeError)
			})

			it('throws on maxTimers exceeding safe index range', () => {
				expect(() => new TimingWheel({ maxTimers: 0x40000000 })).toThrow(RangeError)
			})

			it('throws on numBuckets exceeding safe index range', () => {
				expect(() => new TimingWheel({ numBuckets: 0x40000000 })).toThrow(RangeError)
			})
		})

		describe('Insert validation', () => {
			it('throws on non-integer handle', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.insert(1.5, 10)).toThrow(RangeError)
			})

			it('throws on negative handle', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.insert(-1, 10)).toThrow(RangeError)
			})

			it('throws on non-finite expiresAt', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.insert(0, NaN)).toThrow(RangeError)
				expect(() => wheel.insert(0, Infinity)).toThrow(RangeError)
			})

			it('throws on negative expiresAt', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.insert(0, -1)).toThrow(RangeError)
			})
		})

		describe('Tick validation', () => {
			it('throws on non-finite now', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.tick(NaN, outHandles, outExpiresAts, outSlots)).toThrow(
					RangeError,
				)
			})

			it('throws on negative now', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				expect(() => wheel.tick(-1, outHandles, outExpiresAts, outSlots)).toThrow(
					RangeError,
				)
			})

			it('throws when output buffers too small', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const smallHandles = new Uint32Array(1)
				const smallExpires = new Float64Array(1)
				const smallSlots = new Int32Array(1)
				expect(() =>
					wheel.tick(100, smallHandles, smallExpires, smallSlots),
				).toThrow(RangeError)
			})

			it('throws when output buffers wrong type', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const wrongHandles = new Float64Array(MAX_TIMERS)
				const wrongExpires = new Uint32Array(MAX_TIMERS)
				const wrongSlots = new Uint16Array(MAX_TIMERS)
				expect(() =>
					wheel.tick(100, wrongHandles, wrongExpires, wrongSlots),
				).toThrow(TypeError)
			})
		})

		describe('Time cannot move backwards', () => {
			it('throws when now is before lastTick', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.tick(10, outHandles, outExpiresAts, outSlots)
				expect(() => wheel.tick(5, outHandles, outExpiresAts, outSlots)).toThrow(
					RangeError,
				)
			})

			it('throws when now goes backwards within same bucket', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.tick(5.5, outHandles, outExpiresAts, outSlots)
				// 5.2 is < 5.5 even though same bucket (targetTick = 5)
				expect(() => wheel.tick(5.2, outHandles, outExpiresAts, outSlots)).toThrow(
					RangeError,
				)
			})

			it('allows same now value (same bucket re-tick)', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				// Same now is allowed
				expect(() => wheel.tick(5, outHandles, outExpiresAts, outSlots)).not.toThrow()
			})
		})

		describe('Same bucket re-tick', () => {
			it('re-scans current bucket to catch newly inserted timers', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 5)
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				// Insert another timer in same bucket (tick 5) after ticking
				wheel.insert(20, 5)
				// Re-tick at same time should catch it
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(20)
			})
		})

		describe('Order guarantees', () => {
			it('within same bucket, fires LIFO (last inserted, first fired)', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 5)
				wheel.insert(11, 5)
				wheel.insert(12, 5)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(3)
				// LIFO order: last inserted (12) fires first
				expect(outHandles[0]).toBe(12)
				expect(outHandles[1]).toBe(11)
				expect(outHandles[2]).toBe(10)
			})

			it('across different buckets, fires chronological by expiry time', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Insert in reverse chronological order
				wheel.insert(30, 7)
				wheel.insert(20, 5)
				wheel.insert(10, 3)

				let fired = []
				for (let now = 0; now <= 7; now++) {
					const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
					for (let i = 0; i < count; i++) {
						fired.push(outHandles[i])
					}
				}
				expect(fired).toEqual([10, 20, 30])
			})

			it('canceling an earlier timer does not affect later timer order', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const slotA = wheel.insert(10, 5)
				const slotB = wheel.insert(20, 7)
				wheel.cancel(slotA) // cancel earlier timer

				let fired = []
				for (let now = 0; now <= 7; now++) {
					const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
					for (let i = 0; i < count; i++) {
						fired.push(outHandles[i])
					}
				}
				// Only timer B fires, at tick 7
				expect(fired).toEqual([20])
			})

			it('insertion time does not override expiry time (different frames)', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Insert later-expiring timer first, then earlier-expiring timer second
				wheel.insert(10, 10)
				wheel.insert(20, 3)

				let fired = []
				for (let now = 0; now <= 10; now++) {
					const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
					for (let i = 0; i < count; i++) {
						fired.push(outHandles[i])
					}
				}
				// Timer at tick 3 fires before timer at tick 10 despite being inserted later
				expect(fired).toEqual([20, 10])
			})

			it('overdue timer fires on next tick regardless of original expiry', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.tick(5, outHandles, outExpiresAts, outSlots)
				// Insert timer that expired at tick 2 (already overdue)
				wheel.insert(42, 2)
				// Should fire on next tick (tick 6)
				const count = wheel.tick(6, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('cancel mid-iteration is safe (next slot cached before cancel)', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(10, 5)
				wheel.insert(11, 5)
				wheel.insert(12, 5)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(3)
				// All three fired despite cancel() modifying list during traversal
				const fired = new Set()
				for (let i = 0; i < count; i++) {
					fired.add(outHandles[i])
				}
				expect(fired.has(10)).toBe(true)
				expect(fired.has(11)).toBe(true)
				expect(fired.has(12)).toBe(true)
			})
		})

		describe('Runtime timer behavior', () => {
			it('fires timers in chronological order across small time steps', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Schedule timers to fire at ticks 2, 5, 7
				wheel.insert(100, 2)
				wheel.insert(101, 5)
				wheel.insert(102, 7)

				let fired = []
				// Advance time one tick at a time
				for (let now = 0; now <= 7; now++) {
					const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
					for (let i = 0; i < count; i++) {
						fired.push(outHandles[i])
					}
				}
				expect(fired).toEqual([100, 101, 102])
			})

			it('handles rescheduling a cancelled timer', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const slot = wheel.insert(42, 10)
				wheel.cancel(slot)
				// Re-insert same handle with new expiry
				const slot2 = wheel.insert(42, 3)
				expect(slot2).toBeGreaterThanOrEqual(0)
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(1)
				expect(outHandles[0]).toBe(42)
			})

			it('fires no timers when wheel is empty after all consumed', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				wheel.insert(1, 1)
				wheel.tick(1, outHandles, outExpiresAts, outSlots)
				// Many ticks later, nothing should fire
				let totalFired = 0
				for (let now = 2; now <= 100; now++) {
					totalFired += wheel.tick(now, outHandles, outExpiresAts, outSlots)
				}
				expect(totalFired).toBe(0)
			})

			it('handles many timers expiring in the same tick', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				const numTimers = MAX_TIMERS
				for (let i = 0; i < numTimers; i++) {
					wheel.insert(i, 5)
				}
				const count = wheel.tick(5, outHandles, outExpiresAts, outSlots)
				expect(count).toBe(numTimers)
				// All handles should be present
				const fired = new Set()
				for (let i = 0; i < count; i++) {
					fired.add(outHandles[i])
				}
				for (let i = 0; i < numTimers; i++) {
					expect(fired.has(i)).toBe(true)
				}
			})

			it('works across multiple wheel rotations', () => {
				const wheel = new TimingWheel({
					numBuckets: NUM_BUCKETS,
					bucketRange: BUCKET_RANGE,
					maxTimers: MAX_TIMERS,
				})
				// Horizon = 8. Schedule timers at ticks 8, 16, 24 (3 rotations)
				wheel.insert(10, 8)
				wheel.insert(11, 16)
				wheel.insert(12, 24)

				let fired = []
				for (let now = 0; now <= 24; now++) {
					const count = wheel.tick(now, outHandles, outExpiresAts, outSlots)
					for (let i = 0; i < count; i++) {
						fired.push(outHandles[i])
					}
				}
				expect(fired).toEqual([10, 11, 12])
			})
		})
	})

	await testManager.runAllTests()
}
