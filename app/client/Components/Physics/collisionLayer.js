/**
 * A component that defines an entity's physics collision group and mask.
 * Used by collision system to determine which entities can interact.
 */
export const collisionLayer = {
	/**
	 * Collision group this entity belongs to.
	 * Accepts either a raw numeric value with a single bit set (e.g., 1, 2, 4, 8...)
	 * or a named group string (e.g., "PLAYER", "ENEMY") resolved at load time via
	 * `PhysicsLayers` in `@managers/PhysicsManager/PhysicsLayers.js`.
	 * @example
	 * // In a prefab: "collisionLayer": { "group": "PLAYER" }
	 * @example
	 * // In a prefab: "collisionLayer": { "group": 1 } // raw bitmask, also valid
	 */
	group: {
		type: 'physicsGroup',
		default: 'NONE',
	},
}