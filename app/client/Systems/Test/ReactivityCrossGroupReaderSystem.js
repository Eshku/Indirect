const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { systemManager } = engine.getManagers()

const { reactivityComponent, reactivityTarget } = ecs.getComponentIDs()

/**
 * ReactivityCrossGroupReaderSystem — runs in the Visuals group and reads changes made
 * by the ReactivityCrossGroupWriterSystem (Logic group). Verifies same-frame,
 * cross-group reactivity for direct writes (`mark...Dirty`).
 */

const reactiveQuery = ecs.getQuery({
	with: [reactivityTarget, reactivityComponent],
	modified: [reactivityComponent],
})

const entityQuery = ecs.getQuery({
	with: [reactivityTarget, reactivityComponent],
})

let scratchBuffer = ecs.createScratchBuffer()
let testComplete = false
let testEntityId = null
let foundOnVersion = undefined
let broadPhaseFoundTick = undefined
let narrowPhaseFoundVersion = undefined

ecs.registerTask({
	name: 'ReactivityCrossGroupReader',
	frequency: 'pre-render',
	type: 'main_thread',
	function: ({ frameCounter }) => {
		if (testComplete) return

		testEntityId = entityQuery.getSingleEntity()

		if (!testEntityId) return // Wait for the writer system to create it

		const entityLocation = {}
		if (!ecs.getEntityLocation(testEntityId, entityLocation)) return
		//entity exist

		const { chunkId } = entityLocation
		const reactivity = ecs.getComponentData(chunkId, reactivityComponent)
		const currentValue = reactivity.value[entityLocation.indexInChunk]

		// For logging purposes, we can get the current version directly from the scheduler.
		const currentVersion = systemManager.scheduler.globalVersion

		console.log(`READER LOGS:`)

		//! frame one change detected, that might be an issue.

		console.log(
			`Frame ${frameCounter}: Found entity with reactivity value ${currentValue} on Version ${currentVersion}`,
		)

		foundOnVersion = currentVersion

		const changedChunks = reactiveQuery.getChunks()
		if (changedChunks > 0) {
			broadPhaseFoundTick = currentVersion
		}
		//! MUST DETECT CHANGE AS SOON AS CHANGE MADE

		console.log(`Changed chunks (Broad Phase):`)
		console.log(changedChunks)

		const dirtyCount = ecs.getDirty(chunkId, reactivityComponent, scratchBuffer)
		if (dirtyCount > 0) {
			narrowPhaseFoundVersion = currentVersion
		}
		console.log(`Entity Dirty Count (Narrow Phase): ${dirtyCount}`)

		//! Quiet check next frame will be added later.

		if (currentVersion === foundOnVersion + 1) {
			const changedChunks = reactiveQuery.getChunks()
			const dirtyCount = ecs.getDirty(chunkId, reactivityComponent, scratchBuffer)

			console.log(`Next Frame found:`)
			console.log(`Chunks:`)
			console.log(changedChunks)
			console.log(`Entities:`)
			console.log(dirtyCount)

			testComplete = true
			//if implementation is correct we should stop there, that is last silent check when entity is created + 1 frame.
		}
	},
})

