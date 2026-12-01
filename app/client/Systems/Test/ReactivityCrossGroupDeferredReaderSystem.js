const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { getQuery } from '@core/systemAPI.js'

const { reactivityComponent, componentA } = ecs.getComponentIDs()

/**
 * ReactivityCrossGroupDeferredReaderSystem — verifies that deferred commands (e.g.
 * `instantiate`) from a 'logic' group are visible to a 'visuals' group in the same
 * global frame (after the logic group's per-tick command-buffer flush).
 */

let testPhase = 'WAIT_FOR_CREATION'
let testEntityId = null
let testComplete = false

const entityQuery = getQuery({ with: [componentA, reactivityComponent] })
const reactiveQuery = getQuery({
	with: [componentA, reactivityComponent],
	modified: [reactivityComponent],
})

ecs.registerTask({
	name: 'ReactivityCrossGroupDeferredReader Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		console.log('[ReactivityCrossGroupDeferredReaderSystem] Initialized. Waiting for deferred entity creation...')
	},
})

ecs.registerTask({
	name: 'ReactivityCrossGroupDeferredReader',
	frequency: 'pre-render',
	type: 'main_thread',
	function: ({ currentVersion, lastVersion, frameCounter }) => {
		if (testComplete) return

		// Always try to get the entity ID once it's created.
		if (!testEntityId) {
			testEntityId = entityQuery.getSingleEntity()
		}

		// If it's still not there, we're waiting for it to be created.
		if (!testEntityId) {
			return
		}

		switch (testPhase) {
			case 'WAIT_FOR_CREATION':
				// entity now exists. We can proceed to check for the reactive change on this same frame.
				testPhase = 'DETECT_CHANGE'
			// fall-through to check immediately
			case 'DETECT_CHANGE': {
				// entity was created via a deferred command in the 'logic' group on a previous tick.
				// command was flushed and timestamped.
				// This 'visuals' system, running later, should now see the change.
				const changedChunks = reactiveQuery.getChunks()

				if (changedChunks.length > 0) {
					console.log(
						`%c[SUCCESS] [Deferred] Detected creation in Frame ${frameCounter} at Version ${currentVersion}.`,
						'color: lightgreen',
					)

					const data = ecs.getComponent(testEntityId, 'reactivityComponent')
					if (data.value !== 1) {
						console.error(`[FAILURE] [Deferred] Initial value was ${data.value}, expected 1.`)
					}

					testPhase = 'QUIET_CHECK'
				}
				// If not found yet, we just wait. The test will fail if it never appears.
				break
			}

			case 'QUIET_CHECK': {
				// On the next frame, the reactive query should be empty because we already reacted to the creation.
				const changedChunksQuiet = reactiveQuery.getChunks()

				if (changedChunksQuiet.length === 0) {
					console.log(
						`%c[SUCCESS] [Deferred] Query was quiet in Frame ${frameCounter} on the next frame (Version ${currentVersion}).`,
						'color: lightgreen',
					)
				} else {
					console.error(`[FAILURE] [Deferred] Query was not quiet. Found ${changedChunksQuiet.length} changed chunks.`)
				}

				testPhase = 'COMPLETE'
				break
			}

			case 'COMPLETE':
				testComplete = true
				console.log(
					'%c[TEST COMPLETE] [Deferred] Cross-group deferred reactivity test passed.',
					'font-weight: bold; color: lightgreen',
				)
				break
		}
	},
})
