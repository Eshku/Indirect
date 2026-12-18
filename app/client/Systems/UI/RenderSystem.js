const { engine } = await import(`@client/Engine.js`)
const ecs = await import(`@core/ecs.js`)

const { gameManager } = engine.getManagers()

const app = gameManager.getApp()
const renderer = app.renderer

/**
 * RenderSystem — executes the renderer each frame in the render frequency group.
 * Runs before PerformanceMonitor so the monitor can capture full-frame render timing.
 * Hard dependency: Render -> PerformanceMonitor (declared in systemConfig.js taskOrdering).
 *
 * Timing is recorded automatically by the Scheduler in _executeJob for every MAIN job,
 * so RenderSystem does not record its own timing (avoiding double counting).
 */

ecs.registerTask({
	name: 'Render',
	frequency: 'render',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		renderer.render(app.stage)
	},
})
