const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()

/**
 * TimedSystemTest — verifies that numeric (timed) frequencies work.
 *
 */

// Module-scope state (was `this.lastRunTick`).
let lastRunTick = -1

// --- Timed work task: runs at 1 update/second, logs the current version ---
ecs.registerTask({
	name: 'TimedSystemTest Tick',
	frequency: 1,
	type: 'main_thread',
	function: ({ deltaTime, currentVersion }) => {
		// Avoid logging on the very first frame if it happens to run.
		if (lastRunTick === currentVersion) return

		console.log(
			`%c[TimedSystemTest] Update called at version: ${currentVersion}. (DeltaTime since last run: ${deltaTime.toFixed(4)}s)`,
			'color: yellow',
		)

		lastRunTick = currentVersion
	},
})
