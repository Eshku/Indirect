const { engine } = await import(`@client/Engine.js`)
const { ecs, testManager } = engine.getManagers()
const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

import { getQuery } from '@core/systemAPI.js'

const { reactivityComponent } = ecs.getComponentIDs()

/**
 * ReactivityCrossGroupTimedReaderSystem — verifies that a system in a `Timed` group
 * can react to changes from a `Logic` group within the same frame.
 */

let testPhase = 'INIT'
let testEntityId = null
let testComplete = false
let resolveTest = null

const entityQuery = getQuery({ with: [reactivityComponent] })
const reactiveQuery = getQuery({
	with: [reactivityComponent],
	modified: [reactivityComponent],
})

ecs.registerTask({
	name: 'ReactivityCrossGroupTimedReader Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// This query is generic enough to find the entity from either the direct or deferred writer.
		// (query created at module scope; this init only registers the test)

		describe('Reactivity Cross-Group (Logic -> Timed)', () => {
			it('should detect change from Logic group in the same frame', async () => {
				await new Promise(resolve => {
					resolveTest = resolve
				})
			})
		})

		testManager.runAllTests()
	},
})

// --- Timed work task: detection state machine (runs at 1 update/second) ---
ecs.registerTask({
	name: 'ReactivityCrossGroupTimedReader',
	frequency: 1,
	type: 'main_thread',
	function: () => {
		if (testComplete || !resolveTest) return

		if (!testEntityId) {
			testEntityId = entityQuery.getSingleEntity()
			if (!testEntityId) return // Wait for writer to create it
		}

		switch (testPhase) {
			case 'INIT':
				// On our first run, the writer has likely already made its change.
				// We check for the change immediately.

				const changedChunks = reactiveQuery.getChunks()

				if (changedChunks.length > 0) {
					expect(changedChunks.length).toBe(1, '[Timed] Should detect change from Logic group in the same frame.')
					testPhase = 'COMPLETE'
				}
				break

			case 'COMPLETE':
				testComplete = true
				resolveTest()
				break
		}
	},
})
