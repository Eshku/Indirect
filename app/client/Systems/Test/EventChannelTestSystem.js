import { engine } from '@client/Engine.js'
const ecs = await import('@core/ecs.js')
const { testManager } = engine.getManagers()

const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

/**
 * EventChannelTestSystem — tests the InstantEventChannel primitive via the EventManager.
 *
 * Covers single push, atomic push, batch push, atomic batch push, capacity
 * limits, clear() semantics, and the missing-property stale-data behavior.
 */

//! No parallel tests yet, not fully implemented.

async function runEventChannelTests() {
	const testEvents = ecs.getEvents().testEvents

	const cleanup = () => {
		testEvents.clear()
	}

	describe('EventChannel: Single Push', () => {
		it('push writes correct values and increments count', () => {
			cleanup()
			testEvents.push(42, 7)
			expect(testEvents.getCount()).toBe(1)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(42)
			expect(tick[0]).toBe(7)
		})

		it('push appends subsequent events at increasing indices', () => {
			cleanup()
			testEvents.push(1, 10)
			testEvents.push(2, 20)
			testEvents.push(3, 30)
			expect(testEvents.getCount()).toBe(3)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(1)
			expect(tick[0]).toBe(10)
			expect(value[1]).toBe(2)
			expect(tick[1]).toBe(20)
			expect(value[2]).toBe(3)
			expect(tick[2]).toBe(30)
		})

		it('pushAtomic writes correct values and increments count', () => {
			cleanup()
			testEvents.pushAtomic(99, 5)
			expect(testEvents.getCount()).toBe(1)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(99)
			expect(tick[0]).toBe(5)
		})

		it('pushAtomic appends subsequent events at increasing indices', () => {
			cleanup()
			testEvents.pushAtomic(4, 40)
			testEvents.pushAtomic(5, 50)
			expect(testEvents.getCount()).toBe(2)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(4)
			expect(tick[0]).toBe(40)
			expect(value[1]).toBe(5)
			expect(tick[1]).toBe(50)
		})
	})

	describe('EventChannel: Batch Push', () => {
		it('pushBatch copies SoA data and increments count', () => {
			cleanup()
			const batch = testEvents.createBatch(3)
			batch.value[0] = 10
			batch.tick[0] = 100
			batch.value[1] = 20
			batch.tick[1] = 200
			batch.value[2] = 30
			batch.tick[2] = 300

			testEvents.pushBatch(batch, 3)
			expect(testEvents.getCount()).toBe(3)

			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(10)
			expect(tick[0]).toBe(100)
			expect(value[1]).toBe(20)
			expect(tick[1]).toBe(200)
			expect(value[2]).toBe(30)
			expect(tick[2]).toBe(300)
		})

		it('pushBatch pushes a partial count from a larger batch', () => {
			cleanup()
			const batch = testEvents.createBatch(5)
			batch.value[0] = 1
			batch.tick[0] = 10
			batch.value[1] = 2
			batch.tick[1] = 20
			batch.value[2] = 3
			batch.tick[2] = 30

			testEvents.pushBatch(batch, 2)
			expect(testEvents.getCount()).toBe(2)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(1)
			expect(tick[0]).toBe(10)
			expect(value[1]).toBe(2)
			expect(tick[1]).toBe(20)
		})

		it('pushBatchAtomic copies SoA data and increments count', () => {
			cleanup()
			const batch = testEvents.createBatch(2)
			batch.value[0] = 77
			batch.tick[0] = 700
			batch.value[1] = 88
			batch.tick[1] = 800

			testEvents.pushBatchAtomic(batch, 2)
			expect(testEvents.getCount()).toBe(2)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(77)
			expect(tick[0]).toBe(700)
			expect(value[1]).toBe(88)
			expect(tick[1]).toBe(800)
		})
	})

	describe('EventChannel: Capacity Limits', () => {
		it('push drops event when channel is full', () => {
			cleanup()
			for (let i = 0; i < testEvents.capacity; i++) {
				testEvents.push(i, i)
			}
			expect(testEvents.getCount()).toBe(testEvents.capacity)

			// One more push should be dropped.
			testEvents.push(999, 999)
			expect(testEvents.getCount()).toBe(testEvents.capacity)
		})

		it('pushBatch drops batch when it would exceed capacity', () => {
			cleanup()
			const batch = testEvents.createBatch(5)
			batch.value[0] = 1
			batch.tick[0] = 10

			// Fill all but one slot.
			for (let i = 0; i < testEvents.capacity - 1; i++) {
				testEvents.push(i, i)
			}
			expect(testEvents.getCount()).toBe(testEvents.capacity - 1)

			// Batch of 5 won't fit in 1 remaining slot -> dropped, count unchanged.
			testEvents.pushBatch(batch, 5)
			expect(testEvents.getCount()).toBe(testEvents.capacity - 1)
		})

		it('pushBatchAtomic drops batch when it would exceed capacity (no ghost events)', () => {
			cleanup()
			const batch = testEvents.createBatch(5)
			batch.value[0] = 1
			batch.tick[0] = 10

			for (let i = 0; i < testEvents.capacity - 1; i++) {
				testEvents.push(i, i)
			}
			expect(testEvents.getCount()).toBe(testEvents.capacity - 1)

			testEvents.pushBatchAtomic(batch, 5)
			expect(testEvents.getCount()).toBe(testEvents.capacity - 1)
			// The slot at index (capacity - 1) must not contain the batch's data.
			const { value, tick } = testEvents.getBuffers()
			expect(value[testEvents.capacity - 1]).not.toBe(1)
			expect(tick[testEvents.capacity - 1]).not.toBe(10)
		})
	})

	describe('EventChannel: clear() semantics', () => {
		it('clear resets count to 0 but does not zero underlying data', () => {
			cleanup()
			testEvents.push(123, 456)
			expect(testEvents.getCount()).toBe(1)

			testEvents.clear()
			expect(testEvents.getCount()).toBe(0)

			// Data at index 0 should still hold the old values (not zeroed).
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(123)
			expect(tick[0]).toBe(456)
		})

		it('new events overwrite cleared slots', () => {
			cleanup()
			testEvents.push(1, 10)
			testEvents.clear()
			testEvents.push(2, 20)
			expect(testEvents.getCount()).toBe(1)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(2)
			expect(tick[0]).toBe(20)
		})
	})

	describe('EventChannel: Missing Property (stale data)', () => {
		it('pushBatch missing property leaves old buffer contents, not zeroed', () => {
			cleanup()
			// Seed index 0 with known tick data.
			testEvents.push(10, 100)
			testEvents.clear() // count -> 0, data at index 0 untouched (value=10, tick=100)

			// Batch object genuinely MISSING the 'tick' property (createBatch would pre-allocate it as zeroed).
			const batch = { value: new Uint32Array([999]) }

			testEvents.pushBatch(batch, 1)
			expect(testEvents.getCount()).toBe(1)

			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(999)
			// tick[0] retains the OLD value (100) — it was NOT zeroed.
			expect(tick[0]).toBe(100)
		})

		it('pushBatchAtomic missing property leaves old buffer contents, not zeroed', () => {
			cleanup()
			testEvents.push(10, 100)
			testEvents.clear() // count -> 0, data at index 0 untouched (value=10, tick=100)

			// Batch object genuinely MISSING the 'tick' property.
			const batch = { value: new Uint32Array([999]) }

			testEvents.pushBatchAtomic(batch, 1)
			expect(testEvents.getCount()).toBe(1)

			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(999)
			// tick[0] retains the OLD value (100) — it was NOT zeroed.
			expect(tick[0]).toBe(100)
		})
	})

	describe('EventChannel: SoA data integrity across frames', () => {
		it('writes and reads multiple frames without cross-contamination', () => {
			cleanup()
			// Frame 1
			testEvents.push(1, 10)
			expect(testEvents.getCount()).toBe(1)
			testEvents.clear()

			// Frame 2
			testEvents.push(2, 20)
			expect(testEvents.getCount()).toBe(1)
			const { value, tick } = testEvents.getBuffers()
			expect(value[0]).toBe(2)
			expect(tick[0]).toBe(20)
			testEvents.clear()

			expect(testEvents.getCount()).toBe(0)
		})
	})

	testManager.runAllTests()
}

ecs.registerTask({
	name: 'EventChannelTest',
	frequency: 'init',
	type: 'main_thread',
	function: runEventChannelTests,
})
