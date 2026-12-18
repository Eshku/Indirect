/**
 * Registry for named singleton entities.
 * Allows systems to look up well-known entities (e.g., 'player', 'cursor')
 * by name without each system performing its own query lookup or registering
 * duplicate init tasks just to cache an entity ID.
 */
export class SingletonRegistry {
	constructor() {
		this.singletons = new Map()
	}

	register(name, entityId) {
		if (!entityId) {
			console.error(`Attempted to register singleton ${name} without ID, skipping.`)
			return
		}

		this.singletons.set(name, entityId)
	}

	get(name) {
		return this.singletons.get(name)
	}

	has(name) {
		return this.singletons.has(name)
	}

	/**
	 * Returns all registered singletons as a plain object, keyed by name.
	 * Useful for destructuring at module scope: `const { player } = registry.getAll()`.
	 * @returns {Object.<string, bigint>}
	 */
	getAll() {
		const result = {}
		for (const [name, entityId] of this.singletons.entries()) {
			result[name] = entityId
		}
		return result
	}

	unregister(name) {
		this.singletons.delete(name)
	}

	clear() {
		this.singletons.clear()
	}
}

export const singletonRegistry = new SingletonRegistry()
