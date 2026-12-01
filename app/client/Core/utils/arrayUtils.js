/**
 * Flattens a nested array of arbitrary depth into a single flat array.
 * 
 * Iterative (no recursion) to avoid stack limits on deep nesting.
 *
 * @param {Array} array The (possibly nested) array to flatten.
 * @returns {Array} A flat array of all non-array elements, in order.
 */
export function flatten(array) {
	const result = []
	const stack = []
	for (let i = array.length - 1; i >= 0; i--) stack.push(array[i])
	while (stack.length) {
		const item = stack.pop()
		if (Array.isArray(item)) {
			for (let i = item.length - 1; i >= 0; i--) stack.push(item[i])
		} else {
			result.push(item)
		}
	}
	return result
}
