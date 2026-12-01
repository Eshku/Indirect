/**
 * Specialized Radix Sort implementations for fixed array counts.
 *
 * Naming scheme: radixSort<N>x<bits>
 *   N = total number of TypedArrays sorted together (1 key + M values)
 *   bits = key width (32 or 64)
 *
 * These versions eliminate the null-check branches in the hot loop
 * by inlining writes for a fixed number of parallel arrays.
 */

const COUNT_BUFFER = new Uint32Array(256)

// ---------------------------------------------------------------------------
// radixSort3x64 — keys + 2 value arrays (Uint32, Uint16)
// ---------------------------------------------------------------------------

/**
 * Sorts 64-bit keys with 2 parallel value arrays (Uint32, Uint16).
 * Total: 3 TypedArrays.
 */
export function radixSort3x64(keys, values1, values2, tempKeys, tempValues1, tempValues2) {
	let currentKeys = keys
	let currentValues1 = values1
	let currentValues2 = values2
	let nextKeys = tempKeys
	let nextValues1 = tempValues1
	let nextValues2 = tempValues2

	for (let shift = 0; shift < 64; shift += 8) {
		countingSort3x64ByDigit(currentKeys, currentValues1, currentValues2, nextKeys, nextValues1, nextValues2, shift)

		;[currentKeys, nextKeys] = [nextKeys, currentKeys]
		;[currentValues1, nextValues1] = [nextValues1, currentValues1]
		;[currentValues2, nextValues2] = [nextValues2, currentValues2]
	}

	if (currentKeys !== keys) {
		keys.set(currentKeys)
		values1.set(currentValues1)
		values2.set(currentValues2)
	}
}

function countingSort3x64ByDigit(inputKeys, inputValues1, inputValues2, outputKeys, outputValues1, outputValues2, shift) {
	const n = inputKeys.length
	const digitMask = 0xFFn
	COUNT_BUFFER.fill(0)

	for (let i = 0; i < n; i++) {
		const digit = Number((inputKeys[i] >> BigInt(shift)) & digitMask)
		COUNT_BUFFER[digit]++
	}

	for (let i = 1; i < 256; i++) {
		COUNT_BUFFER[i] += COUNT_BUFFER[i - 1]
	}

	for (let i = n - 1; i >= 0; i--) {
		const key = inputKeys[i]
		const value1 = inputValues1[i]
		const value2 = inputValues2[i]
		const digit = Number((key >> BigInt(shift)) & digitMask)

		const position = COUNT_BUFFER[digit] - 1
		outputKeys[position] = key
		outputValues1[position] = value1
		outputValues2[position] = value2

		COUNT_BUFFER[digit]--
	}
}

// ---------------------------------------------------------------------------
// radixSort4x64 — keys + 3 value arrays (Uint32, Uint16, Uint32)
// ---------------------------------------------------------------------------

/**
 * Sorts 64-bit keys with 3 parallel value arrays (Uint32, Uint16, Uint32).
 * Total: 4 TypedArrays.
 */
export function radixSort4x64(keys, values1, values2, values3, tempKeys, tempValues1, tempValues2, tempValues3) {
	let currentKeys = keys
	let currentValues1 = values1
	let currentValues2 = values2
	let currentValues3 = values3
	let nextKeys = tempKeys
	let nextValues1 = tempValues1
	let nextValues2 = tempValues2
	let nextValues3 = tempValues3

	for (let shift = 0; shift < 64; shift += 8) {
		countingSort4x64ByDigit(currentKeys, currentValues1, currentValues2, currentValues3, nextKeys, nextValues1, nextValues2, nextValues3, shift)

		;[currentKeys, nextKeys] = [nextKeys, currentKeys]
		;[currentValues1, nextValues1] = [nextValues1, currentValues1]
		;[currentValues2, nextValues2] = [nextValues2, currentValues2]
		;[currentValues3, nextValues3] = [nextValues3, currentValues3]
	}

	if (currentKeys !== keys) {
		keys.set(currentKeys)
		values1.set(currentValues1)
		values2.set(currentValues2)
		values3.set(currentValues3)
	}
}

function countingSort4x64ByDigit(inputKeys, inputValues1, inputValues2, inputValues3, outputKeys, outputValues1, outputValues2, outputValues3, shift) {
	const n = inputKeys.length
	const digitMask = 0xFFn
	COUNT_BUFFER.fill(0)

	for (let i = 0; i < n; i++) {
		const digit = Number((inputKeys[i] >> BigInt(shift)) & digitMask)
		COUNT_BUFFER[digit]++
	}

	for (let i = 1; i < 256; i++) {
		COUNT_BUFFER[i] += COUNT_BUFFER[i - 1]
	}

	for (let i = n - 1; i >= 0; i--) {
		const key = inputKeys[i]
		const value1 = inputValues1[i]
		const value2 = inputValues2[i]
		const value3 = inputValues3[i]
		const digit = Number((key >> BigInt(shift)) & digitMask)

		const position = COUNT_BUFFER[digit] - 1
		outputKeys[position] = key
		outputValues1[position] = value1
		outputValues2[position] = value2
		outputValues3[position] = value3

		COUNT_BUFFER[digit]--
	}
}

// ---------------------------------------------------------------------------
// radixSort5x64 — keys + 4 value arrays (Uint32, Uint16, Uint32, Uint32)
// ---------------------------------------------------------------------------

/**
 * Sorts 64-bit keys with 4 parallel value arrays (Uint32, Uint16, Uint32, Uint32).
 * Total: 5 TypedArrays.
 */
export function radixSort5x64(keys, values1, values2, values3, values4, tempKeys, tempValues1, tempValues2, tempValues3, tempValues4) {
	let currentKeys = keys
	let currentValues1 = values1
	let currentValues2 = values2
	let currentValues3 = values3
	let currentValues4 = values4
	let nextKeys = tempKeys
	let nextValues1 = tempValues1
	let nextValues2 = tempValues2
	let nextValues3 = tempValues3
	let nextValues4 = tempValues4

	for (let shift = 0; shift < 64; shift += 8) {
		countingSort5x64ByDigit(currentKeys, currentValues1, currentValues2, currentValues3, currentValues4, nextKeys, nextValues1, nextValues2, nextValues3, nextValues4, shift)

		;[currentKeys, nextKeys] = [nextKeys, currentKeys]
		;[currentValues1, nextValues1] = [nextValues1, currentValues1]
		;[currentValues2, nextValues2] = [nextValues2, currentValues2]
		;[currentValues3, nextValues3] = [nextValues3, currentValues3]
		;[currentValues4, nextValues4] = [nextValues4, currentValues4]
	}

	if (currentKeys !== keys) {
		keys.set(currentKeys)
		values1.set(currentValues1)
		values2.set(currentValues2)
		values3.set(currentValues3)
		values4.set(currentValues4)
	}
}

function countingSort5x64ByDigit(inputKeys, inputValues1, inputValues2, inputValues3, inputValues4, outputKeys, outputValues1, outputValues2, outputValues3, outputValues4, shift) {
	const n = inputKeys.length
	const digitMask = 0xFFn
	COUNT_BUFFER.fill(0)

	for (let i = 0; i < n; i++) {
		const digit = Number((inputKeys[i] >> BigInt(shift)) & digitMask)
		COUNT_BUFFER[digit]++
	}

	for (let i = 1; i < 256; i++) {
		COUNT_BUFFER[i] += COUNT_BUFFER[i - 1]
	}

	for (let i = n - 1; i >= 0; i--) {
		const key = inputKeys[i]
		const value1 = inputValues1[i]
		const value2 = inputValues2[i]
		const value3 = inputValues3[i]
		const value4 = inputValues4[i]
		const digit = Number((key >> BigInt(shift)) & digitMask)

		const position = COUNT_BUFFER[digit] - 1
		outputKeys[position] = key
		outputValues1[position] = value1
		outputValues2[position] = value2
		outputValues3[position] = value3
		outputValues4[position] = value4

		COUNT_BUFFER[digit]--
	}
}
