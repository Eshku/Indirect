const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import { compile, instantiate } from '@core/systemAPI.js'

const { reactivityComponent, componentA } = ecs.getComponentIDs()

/**
 * ReactivityCrossGroupDeferredWriterSystem — runs in the Logic group and queues a
 * deferred `instantiate` command. Used to test cross-group reactivity for deferred
 * writes, which are expected to be visible on the NEXT frame.
 */

let testEntityPayload = null
let testEntityId = null
let hasInstantiated = false

ecs.registerTask({
	name: 'ReactivityCrossGroupDeferredWriter Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		// Defer entity creation to ensure all operations happen within the command buffer lifecycle.
		// This returns a placeholder ID. The reader system will find the real ID after the first flush.
		testEntityPayload = compile({
			componentA: {}, // Tag component to isolate this entity from other tests.
			reactivityComponent: { value: 1 },
		})

		testEntityId = null
		hasInstantiated = false // Flag to ensure instantiation happens only once
	},
})

// --- Logic work task: instantiate the entity once (deferred command) ---
ecs.registerTask({
	name: 'ReactivityCrossGroupDeferredWriter',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ currentVersion, frameCounter }) => {
		if (hasInstantiated) return // Only instantiate once

		testEntityId = instantiate(testEntityPayload)
		console.log(
			`instantiate command recorded by Writer in Frame ${frameCounter}, will be timestamped for Version ${currentVersion}`,
		)
		hasInstantiated = true

		// The command buffer will flush at the end of the logic tick, applying the
		// change and timestamping it. The reader system, running in the
		// 'visuals' group, is expected to see this change in the same global frame.
	},
})
