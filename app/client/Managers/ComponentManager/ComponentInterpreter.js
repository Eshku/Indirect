/**
 * A stateless service for transforming component data between its "designer-friendly"
 * high-level format (e.g., objects with strings) and its "engine-friendly" raw,
 * numeric format. This is the single source of truth for both the "write" and "read"
 * data transformation paths.
 *
 * It has no dependencies on any managers and can be safely used at any point
 * in the engine's lifecycle, including the initial schema compilation.
 *
 * ---
 * ### DEV-NOTE: The "Write" Transformation Authority
 * This service is the single authority for the **"Write Path" data transformation**.
 * Its responsibility is to take a high-level, "designer-friendly" data object
 * and interpret it into its raw, "engine-friendly" numeric equivalent. It also handles
 * the reverse "reconstruction" process. It is stateless and has no manager dependencies.
 *
 * Type-specific transformation logic lives in `SchemaTypeRegistry` (registered via
 * `registerType`). This service only orchestrates: looking up the component blueprint,
 * building the transform context, and dispatching each property to its type spec.
 */

import * as Schema from './ComponentSchema.js'
import { schemaTypeRegistry } from './SchemaTypeRegistry.js'

/**
 * Expands shorthands and applies schema defaults to a component data object.
 * This produces a "fully-specified" high-level data object.
 * It does NOT convert values (e.g. string to ID).
 * @param {number} typeID The component's type ID.
 * @param {object | primitive} data The high-level data.
 * @returns {object} A new object with shorthands expanded and defaults applied.
 */
export function resolveComponentData(typeID, data) {
	const info = Schema.componentInfo[typeID]
	if (!info) {
		return data
	}

	let objectData = data

	const dataType = typeof objectData
	if (dataType === 'number' || dataType === 'string' || dataType === 'boolean') {
		const shorthandProp = info.shorthandProp
		if (!shorthandProp) {
			throw new Error(
				`ComponentInterpreter: Invalid shorthand for component "${info.componentName}". ` +
					`No property marked with shorthand: true. Tag components cannot have data.`,
			)
		}
		objectData = { [shorthandProp]: objectData }
	} else if (objectData === null || typeof objectData !== 'object') {
		objectData = {}
	}

	const highLevelDefaults = {}
	for (const propName of info.explicitSchemaKeys) {
		const rep = info.schemaDefs[propName]
		if (rep && rep.default !== undefined) {
			highLevelDefaults[propName] = rep.default
		}
	}

	return { ...highLevelDefaults, ...objectData }
}

/**
 * WRITE PATH:
 * Interprets a high-level data object for a given component, returning a new
 * object with raw, engine-friendly values.
 * @param {number} typeID The component's type ID.
 * @param {object} data The high-level data object to interpret.
 * @returns {object} A new object with the interpreted raw data.
 */
export function interpret(typeID, data) {
	const info = Schema.componentInfo[typeID]
	if (!info) return data

	const rawData = { ...data }
	const propKeys = Object.keys(rawData)
	const context = schemaTypeRegistry.buildContext(info, typeID)

	for (const propName of propKeys) {
		const rep = info.schemaDefs[propName]
		if (!rep) continue

		const propValue = rawData[propName]
		if (propValue === undefined || typeof propValue === 'number') continue

		const typeSpec = schemaTypeRegistry.get(rep.type)
		if (!typeSpec) {
			throw new Error(
				`ComponentInterpreter: Unsupported type "${rep.type}" for property "${propName}" of component "${info.componentName}".`,
			)
		}

		if (typeSpec.isCompound) {
			const extraKeys = typeSpec.interpretCompound(propValue, rep, rawData, context)
			propKeys.push(...extraKeys)
			delete rawData[propName]
		} else {
			rawData[propName] = typeSpec.interpret(propValue, rep, context)
		}
	}
	return rawData
}

/**
 * READ PATH:
 * Reconstructs a high-level, "designer-friendly" data object from a raw,
 * engine-friendly data object.
 * @param {number} typeID The component's type ID.
 * @param {object} rawData The raw data object to reconstruct.
 * @returns {object} A new object with the reconstructed high-level data.
 */
export function reconstruct(typeID, rawData) {
	const info = Schema.componentInfo[typeID]
	if (!info || !rawData) return {}

	const highLevelData = {}
	const context = schemaTypeRegistry.buildContext(info, typeID)

	for (const propName of Object.keys(info.schemaDefs)) {
		const rep = info.schemaDefs[propName]
		if (!rep) continue

		const typeSpec = schemaTypeRegistry.get(rep.type)
		if (!typeSpec) continue

		if (typeSpec.isSubProp && typeSpec.isSubProp(propName, info.schemaDefs)) continue

		const rawValue = rawData[propName]

		if (typeSpec.isCompound) {
			const v = typeSpec.reconstructCompound(rawData, rep, context)
			if (v !== undefined) highLevelData[propName] = v
		} else {
			const v = typeSpec.reconstruct(rawValue, rep, context)
			if (v !== undefined) highLevelData[propName] = v
		}
	}
	return highLevelData
}
