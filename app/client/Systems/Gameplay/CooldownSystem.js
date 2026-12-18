const ecs = await import('@core/ecs.js')

const { weaponCooldown } = ecs.getComponentIDs()

const { player } = ecs.getSingletons()

ecs.registerTask({
	name: 'Cooldown',
	frequency: 'logic',
	type: 'main_thread',
	writes: [weaponCooldown],
	function: ({ deltaTime }) => {
		if (!ecs.isComponentEnabledById(player, weaponCooldown)) return

		const chunkId = ecs.getEntityChunkId(player)
		const indexInChunk = ecs.getEntityIndexInChunk(player)
		const timers = ecs.getComponentData(chunkId, weaponCooldown).timer

		timers[indexInChunk] = Math.max(0, timers[indexInChunk] - deltaTime)
		if (timers[indexInChunk] <= 0) {
			ecs.disableComponent(chunkId, indexInChunk, weaponCooldown)
		}
	},
})
