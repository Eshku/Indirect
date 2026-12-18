import { engine } from '@client/Engine.js'
const ecs = await import('@core/ecs.js')

import { eventManager } from '@managers/EventManager/EventManager.js'

/**
 * EventChannelCleanupSystem — clears all InstantEventChannels at the end of each frame.
 *
 * Runs in pre-render after all logic ticks complete, so any system that consumed
 * events during the logic phase has already read them before they're reset.
 *
 * This is user-space cleanup — the engine does not own when channels are cleared.
 * Tests run in isolation and clear their own channels; the demo uses this system.
 */

ecs.registerTask({
	name: 'EventChannelCleanup',
	frequency: 'pre-render',
	type: 'main_thread',
	function: () => {
		eventManager.clearAllChannels()
	},
})