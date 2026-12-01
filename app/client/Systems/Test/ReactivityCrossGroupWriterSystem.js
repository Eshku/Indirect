const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

import {
	createScratchBuffer,
	getQuery,
	compile,
	instantiateSilent,
	getComponentData,
	markEntityDirty,
	markComponentDirty,
	getDirty,
} from '@core/systemAPI.js'

const { reactivityComponent, reactivityTarget } = ecs.getComponentIDs()

/**
 * ReactivityCrossGroupWriterSystem — runs in the Logic group and directly marks a
 * component as dirty. Used to test cross-group reactivity for direct writes.
 */

let hasWritten = false
let scratchBuffer = createScratchBuffer()

const testQuery = getQuery({ with: [reactivityTarget, reactivityComponent] })
let testPayload = null
let testEntityId = null
const initialValue = 1
const valueToAssign = 2
const reactiveQuery = getQuery({
	with: [reactivityTarget, reactivityComponent],
	modified: [reactivityComponent],
})
let entityLocation = null

ecs.registerTask({
	name: 'ReactivityCrossGroupWriter Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		hasWritten = false

		testPayload = compile({
			reactivityTarget: {},
			reactivityComponent: { value: 1 },
		})

		testEntityId = instantiateSilent(testPayload, 1)

		// Use the new silent creation method to avoid triggering reactivity on creation.
		// This ensures the test only validates the manual dirty marking in the update task.
		testEntityId = ecs.createEntitySilent({
			reactivityTarget: {}, // Tag to easily find this entity
			reactivityComponent: { value: initialValue },
		})
	},
})

ecs.registerTask({
	name: 'ReactivityCrossGroupWriter',
	frequency: 'logic',
	type: 'main_thread',
	function: ({ lastVersion, currentVersion, frameCounter }) => {
		entityLocation = ecs.getEntityLocation(testEntityId)

		if (!entityLocation) return // Wait for entity to be fully initialized

		const { chunkId, indexInChunk } = entityLocation
		const reactivity = getComponentData(chunkId, reactivityComponent)

		if (!hasWritten) {
			reactivity.value[indexInChunk] = valueToAssign // Increment value to ensure a change
			// With the "Global Version" model, we mark with the currentVersion.
			// This is visible to subsequent systems in the same group and subsequent groups in the same frame.
			markEntityDirty(chunkId, indexInChunk, reactivityComponent, currentVersion)
			markComponentDirty(chunkId, reactivityComponent, currentVersion)
			hasWritten = true
			console.log(`%cWRITER LOGS:`, 'color: red; font-weight: bold;')
			console.log(`Frame ${frameCounter}: Wrote value ${valueToAssign} and marked for Version ${currentVersion}`)

			//! check if change is also detectable within same group.
			//! Test within single system simplifies check if logic system A writes + marks, System B - within same group - reads
			const changedChunks = reactiveQuery.getChunks()
			console.log(`Detected chunks within same system (writer) (Broad Phase):`)
			console.log(changedChunks)
			const dirtyCount = getDirty(chunkId, reactivityComponent, scratchBuffer)
			console.log(`Detected entities within same system (writer) (Narrow Phase): ${dirtyCount}`)

			//could also check quite frame there later.
		}
	},
	writes: [reactivityComponent],
})
