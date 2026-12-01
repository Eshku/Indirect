const { engine } = await import(`@client/Engine.js`)
const { ecs } = engine.getManagers()
const { systemManager } = ecs

/**
 * RenderSystem — executes the renderer each frame in the render frequency group.
 * Runs before PerformanceMonitor so the monitor can capture full-frame render timing.
 * Hard dependency: Render -> PerformanceMonitor (declared in systemConfig.js taskOrdering).
 */

ecs.registerTask({
	name: 'Render',
	frequency: 'render',
	type: 'main_thread',
	function: ({ deltaTime }) => {
		const renderer = systemManager.renderer
		const app = systemManager.app
		const renderStartTime = performance.now()
		renderer.render(app.stage)
		const renderEndTime = performance.now()
		systemManager.recordSystemTiming('Render', 'total', renderEndTime - renderStartTime)
	},
})
