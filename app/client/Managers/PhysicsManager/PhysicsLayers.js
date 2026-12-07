/**
 * Physics collision groups. Each group is a bit in a bitmask.
 *
 * These are pure, frozen data so they can be imported anywhere — including
 * stateless compile-time paths — without coupling to any manager instance.
 * @example
 * import { PhysicsLayers } from '@managers/PhysicsManager/PhysicsLayers.js';
 * const playerGroup = PhysicsLayers.PLAYER; // 1
 */

export const PhysicsLayers = Object.freeze({
	NONE: 0, // 0
	PLAYER: 1 << 0, // 1
	ENEMY: 1 << 1, // 2
	PLAYER_PROJECTILE: 1 << 2, // 4
	PICKUP: 1 << 3, // 8
	HAZARD: 1 << 4, // 16
})

/**
 * Collision interaction matrix. For a given layer (the key), the value is a bitmask
 * of all layers it can collide with. Single source of truth for collision rules
 * when authoring prefabs.
 * Keys are numeric group values as strings (Object.freeze preserves integer keys as strings).
 */
export const LayerMasks = Object.freeze({
	[PhysicsLayers.NONE]: PhysicsLayers.NONE, // 0
	[PhysicsLayers.PLAYER]: PhysicsLayers.ENEMY | PhysicsLayers.PICKUP | PhysicsLayers.HAZARD, // 2 | 8 | 16 = 26
	[PhysicsLayers.ENEMY]: PhysicsLayers.PLAYER | PhysicsLayers.PLAYER_PROJECTILE | PhysicsLayers.HAZARD, // 1 | 4 | 16 = 21
	[PhysicsLayers.PLAYER_PROJECTILE]: PhysicsLayers.ENEMY, // 2
	[PhysicsLayers.PICKUP]: PhysicsLayers.PLAYER, // 1
	[PhysicsLayers.HAZARD]: PhysicsLayers.PLAYER | PhysicsLayers.ENEMY, // 1 | 2 = 3
})
