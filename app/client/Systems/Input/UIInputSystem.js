const { eventEmitter } = await import(`@core/Classes/EventEmitter.js`)
const ecs = await import('@core/ecs.js')

const { engine } = await import(`@client/Engine.js`)


const { uiManager, inputManager } = engine.getManagers()

/**
 * UIInputSystem — handles UI and application-level input actions by listening for
 * abstract input events (e.g. 'ToggleConsole'). Performs actions outside the ECS
 * simulation loop (dev tools, window close, toggling top-level UI).
 */

ecs.registerTask({
	name: 'UIInput',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		eventEmitter.on('Input ToggleConsole', onToggleConsole)
		eventEmitter.on('Input TogglePlayerInterface', onTogglePlayerInterface)
		eventEmitter.on('Input CustomClose', onCustomClose)
		eventEmitter.on('Input SecretSequence', onSecretSequence)
	},
})

function onToggleConsole(key) {
	if (key.isActive) {
		if (window.electronAPI?.toggleDevTools) {
			window.electronAPI.toggleDevTools()
		} else {
			console.error('electronAPI.toggleDevTools is not available.')
		}
	}
}

function onTogglePlayerInterface(key) {
	if (key.isActive) {
		// disable/enable player controls to prevent movement while the UI is open.
		const isNowVisible = uiManager.toggle('someUIWindow')
		if (isNowVisible) {
			inputManager.disableInput('ui')
		} else {
			inputManager.enableInput('ui')
		}
		console.log(`TogglePlayerInterface action. UI is now ${isNowVisible ? 'visible' : 'hidden'}.`)
	}
}

function onCustomClose(key) {
	if (key.isActive) {
		window.close()
	}
}

function onSecretSequence(key) {
	if (key.isActive) {
		console.log('Secret sequence activated!')
	}
}
