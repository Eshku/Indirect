const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')

const { immunity } = ecs.getComponentIDs()

const { player } = ecs.getSingletons()

ecs.registerTask({
	name: 'ImmunityTimer',
	frequency: 'logic',
	type: 'main_thread',
	reads: [immunity],
	writes: [immunity],
	function: ({ deltaTime }) => {
		if (!ecs.isComponentEnabledById(player, immunity)) return

		const chunkId = ecs.getEntityChunkId(player)
		const indexInChunk = ecs.getEntityIndexInChunk(player)
		const immunities = ecs.getComponentData(chunkId, immunity)

		const newTime = Math.max(0, immunities.timer[indexInChunk] - deltaTime)
		immunities.timer[indexInChunk] = newTime

		if (newTime <= 0) {
			ecs.disableComponent(chunkId, indexInChunk, immunity)
		}
	},
})

