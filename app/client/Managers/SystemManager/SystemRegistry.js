/**
 * Central registry for system modules, keyed by system name.
 *
 * SystemManager imports each active system file (a module that may contain one or
 * more tasks). This registry stores those modules so they can be cross-referenced
 * by name or ID — useful for HMR, debug tooling, and tying tasks back to the
 * systems/modules they originate from.
 *
 * This intentionally does NOT instantiate system classes or hold system instances.
 * All work runs through tasks; modules here are passive references only.
 */
class SystemRegistry {
	constructor() {
		/**
		 * Stores loaded system modules, keyed by system/module name.
		 * @type {Map<string, object>}
		 */
		this.systemModules = new Map()
	}

	/**
	 * Registers a single loaded system module.
	 * @param {string} systemName - The system/module name.
	 * @param {object} module - The loaded module object.
	 */
	registerSystemModule(systemName, module) {
		if (!this.systemModules.has(systemName)) {
			this.systemModules.set(systemName, module)
		}
	}

	/**
	 * Retrieves a loaded system module by name.
	 * @param {string} systemName - The system name.
	 * @returns {object | undefined} The module, or undefined if not loaded.
	 */
	getSystemModule(systemName) {
		return this.systemModules.get(systemName)
	}

	/**
	 * Unregisters a system module by name.
	 * @param {string} systemName - The system name.
	 * @returns {boolean} True if removed.
	 */
	unregisterSystemModule(systemName) {
		return this.systemModules.delete(systemName)
	}

	/**
	 * Clears all registered system modules.
	 */
	clear() {
		this.systemModules.clear()
	}
}

export const systemRegistry = new SystemRegistry()
