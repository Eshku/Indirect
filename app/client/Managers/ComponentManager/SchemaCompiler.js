import { schemaTypeRegistry } from './SchemaTypeRegistry.js'
const { interpret } = await import('./ComponentInterpreter.js')

/**
 * Parses and compiles a component's declarative schema object.
 *
 * This compiler performs a one-time, start-up compilation of a component's schema. It produces a `componentInfo`
 * object which is the complete blueprint for a component, containing:
 * 1. The low-level memory layout (property offsets, total size, alignment).
 * 2. A pre-compiled object of default values in their final numeric form (`compiledDefaults`).
 * 3. A set of frozen constants for enums and bitmasks (`constants`).
 *
 * ---
 * ### DEV-NOTE: The Architectural Blueprint Compiler
 * This service is the authority for the **one-time, startup schema compilation process**.
 * Its sole responsibility is to read a static `schema`, calculate its memory layout,
 * and pre-compile all necessary metadata, including constants.
 * It acts as a client of the stateless `ComponentInterpreter` to process `default` values
 * into their raw, engine-friendly format. The `componentInfo` object it produces is the
 * definitive blueprint used by all other parts of the engine.
 *
 * Type-specific layout logic lives in `SchemaTypeRegistry` (registered via `registerType`).
 * This compiler only orchestrates: sorting, layout delegation, shorthand detection, and default compilation.
 */
export class SchemaCompiler {
	/**
	 * The main entry point. Parses and compiles a component's schema.
	 * @param {string} componentName - The name of the component.
	 * @param {object} schema - The component's schema object.
	 * @param {number} typeID - The assigned unique ID for this component type.
	 * @returns {{componentInfo: object, constants: object, compiledDefaults: object}}
	 */
	compile(componentName, schema, typeID) {
		const constants = {}
		const compiledDefaults = {}
		const componentInfo = this._parse(componentName, schema, typeID, constants)
		this._compileDefaults(componentInfo, compiledDefaults)
		return { componentInfo, constants, compiledDefaults }
	}

	// --- Stage 1: Parsing Logic (from former SchemaParser.js) ---

	/**
	 * Parses a component's schema into a structured information object.
	 * @param {string} componentName - The name of the component.
	 * @param {object} schema - The component's schema object.
	 * @param {number} typeID - The component's type ID.
	 * @param {object} constants - The object to populate with compiled constants (e.g., enums).
	 * @returns {object} The parsed component information object.
	 * @private
	 */
	_parse(componentName, schema, typeID, constants) {
		const componentInfo = this._createComponentInfo(componentName, schema, typeID)
		const schemaKeys = Object.keys(schema).filter(key => key !== 'meta')

		if (schema === undefined || schemaKeys.length === 0) {
			return componentInfo
		}

		// Sort properties by storage size descending (largest first) to minimize alignment padding.
		// Special properties (flat_array _count) are appended last and excluded from sorting.
		const sortedKeys = this._sortSchemaKeys(schemaKeys, schema)
		componentInfo.explicitSchemaKeys = [...sortedKeys]

		const implicitKeys = []
		for (const propName of sortedKeys) {
			const propDefinition = schema[propName]
			this._parseProperty(propName, propDefinition, componentInfo, implicitKeys, componentName, constants)
		}

		componentInfo.propOrder = [...new Set(componentInfo.propOrder)]

		this._orderCompoundSubProperties(componentInfo)
		this._computeAlignment(componentInfo)
		this._detectShorthandProp(componentName, componentInfo)

		return componentInfo
	}

	/**
	 * Creates the base componentInfo object.
	 * @private
	 */
	_createComponentInfo(componentName, schema, typeID) {
		return {
			typeID,
			componentName,
			propOrder: [],
			explicitSchemaKeys: [],
			schemaDefs: {},
			propLayout: {},
			byteSize: 0,
			alignment: 0,
			shorthandProp: null,
			isTrackable: !!schema.meta?.isTrackable,
		}
	}

	/**
	 * Sorts schema property keys by storage size descending (largest first) to minimize alignment padding.
	 * @param {string[]} schemaKeys - The property names to sort.
	 * @param {object} schema - The full schema object.
	 * @returns {string[]} The sorted property names.
	 * @private
	 */
	_sortSchemaKeys(schemaKeys, schema) {
		return schemaKeys.sort((a, b) => {
			const specA = schemaTypeRegistry.get(schema[a].type)
			const specB = schemaTypeRegistry.get(schema[b].type)
			const sizeA = specA ? specA.byteSize(schema[a]) : 0
			const sizeB = specB ? specB.byteSize(schema[b]) : 0
			return sizeB - sizeA
		})
	}

	/**
	 * Reorders sub-properties of compound types based on order hint.
	 * 'first' moves sub-properties to the start of propOrder.
	 * 'last' moves them to the end.
	 * 'adjacent' (default) keeps them right after the parent property.
	 * @param {object} componentInfo - The parsed component information object.
	 * @private
	 */
	_orderCompoundSubProperties(componentInfo) {
		const firstKeys = []
		const lastKeys = []

		for (const propName of componentInfo.explicitSchemaKeys) {
			const rep = componentInfo.schemaDefs[propName]
			if (!rep) continue

			const spec = schemaTypeRegistry.get(rep.type)
			if (!spec || !spec.isCompound) continue
			if (spec.order === 'adjacent' || !spec.order) continue

			// Collect sub-keys: keys that start with propName but aren't propName itself.
			const subKeys = componentInfo.propOrder.filter(key => key !== propName && key.startsWith(propName))

			if (spec.order === 'first') {
				firstKeys.push(...subKeys)
			} else if (spec.order === 'last') {
				lastKeys.push(...subKeys)
			}

			// Remove sub-keys from their current positions.
			componentInfo.propOrder = componentInfo.propOrder.filter(key => !subKeys.includes(key))
		}

		componentInfo.propOrder = [...firstKeys, ...componentInfo.propOrder, ...lastKeys]
	}

	/**
	 * Computes the component alignment based on the largest member's alignment.
	 * @param {object} componentInfo - The parsed component information object.
	 * @private
	 */
	_computeAlignment(componentInfo) {
		let maxAlignment = 0
		for (const key of componentInfo.propOrder) {
			const prop = componentInfo.propLayout[key]
			if (!prop) continue
			const propAlignment = prop.alignment || prop.arrayConstructor.BYTES_PER_ELEMENT
			maxAlignment = Math.max(maxAlignment, propAlignment)
		}
		componentInfo.alignment = maxAlignment
	}

	/**
	 * Detects the explicit shorthand target (property marked with shorthand: true).
	 * @param {string} componentName - The name of the component.
	 * @param {object} componentInfo - The parsed component information object.
	 * @private
	 */
	_detectShorthandProp(componentName, componentInfo) {
		for (const propName of componentInfo.propOrder) {
			const rep = componentInfo.schemaDefs[propName]
			if (!rep) continue
			if (rep.shorthand === true) {
				if (componentInfo.shorthandProp !== null) {
					throw new Error(
						`SchemaCompiler: Multiple properties marked shorthand: true in "${componentName}". ` +
							`"${componentInfo.shorthandProp}" and "${propName}". Only one shorthand target is allowed.`,
					)
				}
				componentInfo.shorthandProp = propName
			}
		}
	}

	_parseProperty(propName, definitionObject, componentInfo, implicitKeys, componentName, constants) {
		if (typeof definitionObject !== 'object' || definitionObject === null || !definitionObject.type) {
			throw new Error(
				`SchemaCompiler: Invalid schema definition for ${componentName}.${propName}. ` +
					`Must be an object with a 'type' property.`,
			)
		}

		// Auto-select storage type for enums and bitmasks if not specified
		const type = definitionObject.type
		if (type === 'enum' || type === 'bitmask') {
			if (!definitionObject.storageType) {
				const numValues = Object.keys(definitionObject.of).length
				if (numValues <= 256) {
					definitionObject.storageType = 'u8'
				} else if (numValues <= 65536) {
					definitionObject.storageType = 'u16'
				} else {
					definitionObject.storageType = 'u32'
				}
			}
		}

		componentInfo.schemaDefs[propName] = { ...definitionObject, originalKey: propName }
		const handler = schemaTypeRegistry.get(type)

		if (!handler || !handler.compile) {
			throw new Error(`SchemaCompiler: Invalid or unsupported type '${type}' for ${componentName}.${propName}.`)
		}

		handler.compile(propName, definitionObject, componentInfo, implicitKeys, componentName, constants)
	}

	/**
	 * Compiles `compiledDefaults` object by processing the `default`
	 * values defined in the schema.
	 * @param {object} componentInfo - parsed schema info from _parse().
	 * @param {object} compiledDefaults - object to populate with default values.
	 * @private
	 */
	_compileDefaults(componentInfo, compiledDefaults) {
		const defaultValues = {}
		for (const propKey of componentInfo.propOrder) {
			const rep = componentInfo.schemaDefs[propKey]
			const defaultValue = rep && rep.default !== undefined ? rep.default : 0
			defaultValues[propKey] = defaultValue
			compiledDefaults[propKey] = defaultValue
		}

		const interpretedDefaults = interpret(componentInfo.typeID, defaultValues)
		Object.assign(compiledDefaults, interpretedDefaults)
	}
}

export const schemaCompiler = new SchemaCompiler()
