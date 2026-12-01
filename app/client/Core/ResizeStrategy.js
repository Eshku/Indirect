/**
 * Centralized geometric growth strategy for pre-allocated scratch buffers.
 *
 * All scratch buffers in the engine (EntityManager destroy/move/copy/swapped
 * hole/filler/allocated-block arrays, EntityMaskManager batch-move arrays, …)
 * grow through this single function so the growth strategy can be changed in
 * one place.
 *
 * Guarantees:
 *  - At least GROWTH_FACTOR x headroom over the required capacity, so a `+1`
 *    next frame does not retrigger a resize.
 *  - At most one resize per batch (jumps directly to fit + headroom).
 */

export const RESIZE_GROWTH_FACTOR = 1.5

/**
 * Computes the new capacity for a scratch buffer that must hold at least
 * `requiredCapacity` elements.
 *
 * The previous formulation `Math.max(oldCapacity * k, requiredCapacity * k)`
 * is mathematically identical to `requiredCapacity * k` at every call site,
 * because a resize is only ever triggered when `requiredCapacity >= oldCapacity`.
 * The `oldCapacity` term is therefore dead weight and has been removed.
 *
 * @param {number} requiredCapacity Minimum number of elements the buffer must hold.
 * @returns {number} The new capacity to allocate.
 */
export function computeResizeCapacity(requiredCapacity) {
	return Math.ceil(requiredCapacity * RESIZE_GROWTH_FACTOR)
}
