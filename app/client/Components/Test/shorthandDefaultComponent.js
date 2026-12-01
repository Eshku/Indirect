/**
 * A test component to verify the interaction between shorthands and default values.
 */
export const shorthandDefaultComponent = {
	// The property used for shorthand
	value: { type: 'i32', default: -1, shorthand: true },
	// The property that should be filled by default
	text: { type: 'string', default: 'default_text' },
}