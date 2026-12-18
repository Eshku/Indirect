/**
 * A component that manages the "hit flash" visual effect.
 * Enabling/disabling is a cheap bitmask operation via EntityMaskManager,
 * not a structural change.
 */
export const hitFlash = {
	/** time remaining in  hit flash effect. */
	timer: { type: 'f32', default: 0.0 },
	/**  total duration of  hit flash effect. */
	duration: { type: 'f32', default: 0.3 },
}
