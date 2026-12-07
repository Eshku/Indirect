import { TYPED_ARRAY_MAP } from './ComponentSchema.js'
const { interpret } = await import('./ComponentInterpreter.js')

const getTypedArrayConstructor = type => TYPED_ARRAY_MAP[type] || null

/**
 * Aligns `componentInfo.byteSize` to the given `alignment` and returns the resulting offset.
 * Mutates `componentInfo.byteSize` in place.
 * @param {object} componentInfo - The component blueprint being built.
 * @param {number} alignment - The byte alignment requirement (typically BYTES_PER_ELEMENT).
 * @returns {number} The aligned offset for the next property.
 */
const alignOffset = (componentInfo, alignment) => {
	if (alignment > 0 && componentInfo.byteSize % alignment !== 0) {
		componentInfo.byteSize += alignment - (componentInfo.byteSize % alignment)
	}
	return componentInfo.byteSize
}

/**
 * Computes the byte size of a property definition for sorting purposes.
 * Larger types sort first to minimize alignment padding.
 * @param {object} definition - The schema property definition.
 * @returns {number} Byte size of the property's storage type.
 */
const getPropByteSize = definition => {
	const { type, of, capacity, length, storageType } = definition

	// flat_array: total size = capacity * itemSize
	if (type === 'flat_array') {
		const itemType = typeof of === 'string' ? of : (of && of.type) || 'u32'
		const len = capacity || length || 1
		const Ctor = getTypedArrayConstructor(itemType)
		return Ctor ? Ctor.BYTES_PER_ELEMENT * len : 0
	}

	// Resolve storage type for bitmask/enum/string/component
	let resolvedType = storageType || type
	if (type === 'string') resolvedType = 'u32'
	else if (type === 'component') resolvedType = 'u16'

	const Ctor = getTypedArrayConstructor(resolvedType)
	return Ctor ? Ctor.BYTES_PER_ELEMENT : 0
}

/**
 * A registry of processors for different schema property types.
 * Each processor is responsible for parsing its type definition, calculating memory layout,
 * and compiling default values.
 */
const TypeProcessors = {
	// This will be populated below to avoid reference errors during initialization.
}

// First, create all the primitive type processors.
const PrimitiveTypeProcessors = Object.keys(TYPED_ARRAY_MAP).reduce((processors, type) => {
	processors[type] = {
		parse(propName, definition, componentInfo) {
			
			const arrayConstructor = getTypedArrayConstructor(definition.type)
			//console.log(`[SchemaCompiler] Parsing property "${propName}" of type "${definition.type}" for component "${componentInfo.componentName}".`)

			//console.log(`arrayConstructor:`, arrayConstructor)
			const readMethod = `get${arrayConstructor.name.replace('Array', '')}`

			// Align the current offset to the requirement of this property.
			const alignment = arrayConstructor.BYTES_PER_ELEMENT
			const offset = alignOffset(componentInfo, alignment)

			componentInfo.propLayout[propName] = {
				type: definition.type,
				alignment,
				arrayConstructor,
				readMethod,
				offset,
			}

			componentInfo.propOrder.push(propName)
			componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT
		},
	}
	return processors
}, {})

// Now, assign all processors to the main TypeProcessors object.
Object.assign(TypeProcessors, {
	...PrimitiveTypeProcessors,
	string: {
		parse: PrimitiveTypeProcessors.u32.parse, // A string is stored as a u32.
	},
	physicsGroup: {
		parse: PrimitiveTypeProcessors.u32.parse, // A physics group name is stored as a u32.
	},
	component: {
		parse: PrimitiveTypeProcessors.u16.parse, // A component reference is stored as a u16.
	},
	bitmask: {
		/**
		 * DEV-NOTE: A `bitmask` is stored as a single integer (the "bitfield").
		 * The `default` value for a bitmask must be a number, which is a bitwise combination
		 * of the values in the `of` object.
		 */ parse(propName, definition, componentInfo, implicitKeys, componentName, constants) {
			const { storageType, of: flagMap } = definition
			const arrayConstructor = getTypedArrayConstructor(storageType)

			if (typeof flagMap !== 'object' || flagMap === null || Array.isArray(flagMap)) {
				throw new Error(
					`SchemaCompiler: 'of' for bitmask ${componentName}.${propName} must be an object map of flags to integer values.`,
				)
			}

			const readMethod = `get${arrayConstructor.name.replace('Array', '')}`

			// Align the current offset to the requirement of this property.
			const alignment = arrayConstructor.BYTES_PER_ELEMENT
			const offset = alignOffset(componentInfo, alignment)

			componentInfo.propLayout[propName] = {
				type: storageType,
				alignment,
				arrayConstructor,
				readMethod,
				offset,
			}
			componentInfo.propOrder.push(propName)
			componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT

			componentInfo.schemaDefs[propName].flagMap = flagMap
			constants[propName.toUpperCase()] = Object.freeze(flagMap)
		},
	},
	enum: {
		/**
		 * DEV-NOTE (Low-Level): An `enum` is stored as a single integer representing the index of the
		 * string value in the `of` array. For a schema `{ myEnum: { type: 'enum', of: ['A', 'B', 'C'] } }`,
		 * the compiler creates a single property `myEnum` backed by a `Uint8Array` (or `u16`/`u32` for
		 * more options). In a chunk, this array will hold the raw integer indices (0 for 'A', 1 for 'B', etc.).
		 * This is highly memory-efficient, and the engine automatically handles the conversion to and from
		 * the string representation for you when using high-level APIs.
		 */
		parse(propName, definition, componentInfo, implicitKeys, componentName, constants) {
			const { storageType, of: enumMap } = definition
			const arrayConstructor = getTypedArrayConstructor(storageType)

			if (typeof enumMap !== 'object' || enumMap === null || Array.isArray(enumMap)) {
				throw new Error(
					`SchemaCompiler: 'of' for enum ${componentName}.${propName} must be an object map of names to integer values.`,
				)
			}
			const maxValue = (1 << (arrayConstructor.BYTES_PER_ELEMENT * 8)) - 1
			if (Object.keys(enumMap).length > maxValue + 1) {
				throw new Error(
					`SchemaCompiler: Too many values for enum ${componentName}.${propName}. Type '${storageType}' supports ${
						maxValue + 1
					} values, but ${Object.keys(enumMap).length} were provided.`,
				)
			}

			const valueMap = []
			for (const valueName in enumMap) {
				const integerValue = enumMap[valueName]
				valueMap[integerValue] = valueName
			}

			const readMethod = `get${arrayConstructor.name.replace('Array', '')}`

			// Align the current offset to the requirement of this property.
			const alignment = arrayConstructor.BYTES_PER_ELEMENT
			const offset = alignOffset(componentInfo, alignment)

			componentInfo.propLayout[propName] = {
				type: storageType,
				alignment,
				arrayConstructor,
				readMethod,
				offset,
			}
			componentInfo.propOrder.push(propName)
			componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT

			componentInfo.schemaDefs[propName].enumMap = enumMap
			componentInfo.schemaDefs[propName].valueMap = valueMap
			constants[propName.toUpperCase()] = Object.freeze(enumMap)
		},
	},
	flat_array: {
		/**
		 * DEV-NOTE: A `flat_array` is not stored as a nested array. Instead, it is "flattened"
		 * into the component's SoA layout. For a schema like `{ my_array: { type: 'flat_array', of: 'u32', capacity: 3 } }`,
		 * the compiler generates individual properties `my_array0`, `my_array1`, and `my_array2`, each with its
		 * own `Uint32Array` in the chunk.
		 * It also creates an implicit `my_array_count` property (a `u8`) to store the *current* length of the
		 * array for each entity, which can be less than the total capacity.
		 */ parse(propName, definition, componentInfo, implicitKeys, componentName, constants) {
			const { of, capacity, lengthProperty: userDefinedLengthProp } = definition
			const len = capacity ?? definition.length

			if (!of) {
				throw new Error(
					`SchemaCompiler: flat_array schema for ${componentName}.${propName} must have an 'of' property.`,
				)
			}
			if (typeof len !== 'number' || len <= 0 || !Number.isInteger(len)) {
				throw new Error(
					`SchemaCompiler: Invalid 'capacity' or 'length' for flat_array ${componentName}.${propName}. Must be a positive integer.`,
				)
			}

			let itemSchema = of
			if (typeof itemSchema === 'string') {
				itemSchema = { type: itemSchema }
			}

			let itemStorageType
			// Start with the original schema, but we will overwrite the 'type' property.
			let itemRepresentation = { ...itemSchema }
			itemRepresentation.originalType = itemSchema.type // Preserve the high-level type

			switch (itemSchema.type) {
				case 'string':
					itemStorageType = 'u32'
					break
				case 'component':
					itemStorageType = 'u16'
					break
				case 'bitmask': {
					const flagMap = itemSchema.of
					if (typeof flagMap !== 'object' || flagMap === null || Array.isArray(flagMap)) {
						throw new Error(
							`SchemaCompiler: 'of' for bitmask in flat_array ${componentName}.${propName} must be an object map.`,
						)
					}
					// Auto-detect storage type if not provided, based on number of flags.
					if (itemSchema.storageType) {
						itemStorageType = itemSchema.storageType
					} else {
						const numFlags = Object.keys(flagMap).length
						if (numFlags <= 8) itemStorageType = 'u8'
						else if (numFlags <= 16) itemStorageType = 'u16'
						else itemStorageType = 'u32'
					}
					itemRepresentation.flagMap = flagMap
					constants[propName.toUpperCase()] = Object.freeze(flagMap)
					break
				}
				case 'enum':
					const enumMap = itemSchema.of
					if (typeof enumMap !== 'object' || enumMap === null || Array.isArray(enumMap)) {
						throw new Error(
							`SchemaCompiler: 'of' for enum in flat_array ${componentName}.${propName} must be an object map.`,
						)
					}

					const numValues = Object.keys(enumMap).length
					if (numValues <= 256) {
						itemStorageType = 'u8'
					} else if (numValues <= 65536) {
						itemStorageType = 'u16'
					} else {
						itemStorageType = 'u32'
					}

					const valueMap = []
					for (const valueName in enumMap) {
						valueMap[enumMap[valueName]] = valueName
					}
					itemRepresentation.enumMap = enumMap
					itemRepresentation.valueMap = valueMap
					constants[propName.toUpperCase()] = Object.freeze(enumMap)
					break
				default:
					itemStorageType = itemSchema.type
					break
			}

			itemRepresentation.type = itemStorageType

			const arrayConstructor = getTypedArrayConstructor(itemStorageType)
			if (!arrayConstructor) {
				throw new Error(
					`SchemaCompiler: Invalid 'of' type '${itemStorageType}' in flat_array for ${componentName}.${propName}.`,
				)
			}

			componentInfo.schemaDefs[propName].itemRepresentation = itemRepresentation
			componentInfo.schemaDefs[propName].capacity = len

			const itemConstructor = getTypedArrayConstructor(itemRepresentation.type)
			const arrayStartPropName = `${propName}0`
			const lengthPropName = userDefinedLengthProp || `${propName}_count`

			const lengthProperty = userDefinedLengthProp || `${propName}_count`
			componentInfo.schemaDefs[propName].lengthProperty = lengthProperty
			if (componentInfo.propOrder.indexOf(lengthProperty) === -1) {
				const lenPropType = 'u8'
				const lenArrayConstructor = getTypedArrayConstructor(lenPropType)
				componentInfo.propLayout[lengthProperty] = {
					type: lenPropType,
					alignment: lenArrayConstructor.BYTES_PER_ELEMENT,
					arrayConstructor: lenArrayConstructor,
					readMethod: `get${lenArrayConstructor.name.replace('Array', '')}`,
					offset: alignOffset(componentInfo, lenArrayConstructor.BYTES_PER_ELEMENT),
					propName: lengthProperty,
				}
				componentInfo.propOrder.push(lengthProperty)
				implicitKeys.push(lengthProperty)
				componentInfo.byteSize += lenArrayConstructor.BYTES_PER_ELEMENT
			}

			for (let propIndex = 0; propIndex < len; propIndex++) {
				const key = `${propName}${propIndex}`
				const readMethod = `get${arrayConstructor.name.replace('Array', '')}`

				const alignment = arrayConstructor.BYTES_PER_ELEMENT
				const offset = alignOffset(componentInfo, alignment)

				componentInfo.propLayout[key] = { type: itemStorageType, arrayConstructor, readMethod, offset, alignment }
				componentInfo.propOrder.push(key)
				componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT
			}
		},
	},
	rpn: {
		parse(propName, definition, componentInfo, implicitKeys, componentName, constants) {
			const { streamDataType = 'f32', streamCapacity, instanceCapacity } = definition

			if (typeof streamCapacity !== 'number' || streamCapacity <= 0 || !Number.isInteger(streamCapacity)) {
				throw new Error(
					`SchemaCompiler: Invalid 'streamCapacity' for rpn ${componentName}.${propName}. Must be a positive integer.`,
				)
			}
			if (typeof instanceCapacity !== 'number' || instanceCapacity <= 0 || !Number.isInteger(instanceCapacity)) {
				throw new Error(
					`SchemaCompiler: Invalid 'instanceCapacity' for rpn ${componentName}.${propName}. Must be a positive integer.`,
				)
			}

			componentInfo.schemaDefs[propName] = {
				...definition,
				originalKey: propName,
				streamProperty: `${propName}_rpnStream`,
				startsProperty: `${propName}_formulaStarts`,
				lengthsProperty: `${propName}_formulaLengths`,
				streamCapacity,
				instanceCapacity,
			}

			// Create representations for the implicit properties before delegating to another handler.
			// This ensures the target handler finds the expected structure in componentInfo.
			const streamPropName = `${propName}_rpnStream`
			const streamPropDef = { of: streamDataType, capacity: streamCapacity }
			componentInfo.schemaDefs[streamPropName] = {
				type: 'flat_array',
				originalKey: streamPropName,
				...streamPropDef,
			}

			const startsPropName = `${propName}_formulaStarts`
			const startsPropDef = { of: 'i16', capacity: instanceCapacity }
			componentInfo.schemaDefs[startsPropName] = {
				type: 'flat_array',
				originalKey: startsPropName,
				...startsPropDef,
			}

			const lengthsPropName = `${propName}_formulaLengths`
			const lengthsPropDef = { of: 'u8', capacity: instanceCapacity }
			componentInfo.schemaDefs[lengthsPropName] = {
				type: 'flat_array',
				originalKey: lengthsPropName,
				...lengthsPropDef,
			}

			// Delegate to the flat_array handler for the underlying data structures
			const flatArrayHandler = TypeProcessors.flat_array
			flatArrayHandler.parse(streamPropName, streamPropDef, componentInfo, implicitKeys, componentName)
			componentInfo.schemaDefs[propName].streamLengthProperty = `${propName}_rpnStream_count`

			flatArrayHandler.parse(startsPropName, startsPropDef, componentInfo, implicitKeys, componentName)
			flatArrayHandler.parse(lengthsPropName, lengthsPropDef, componentInfo, implicitKeys, componentName)

			// Add the generated properties to the list of keys to be reconstructed.
			implicitKeys.push(streamPropName, startsPropName, lengthsPropName)
		},
	},
})

/**
 * Parses and compiles a component's declarative schema object.
 *
 * This compiler performs a one-time, start-up compilation of a component's schema. It produces a `componentInfo`
 * object which is the complete blueprint for a component, containing:
 * 1. The low-level memory layout (property offsets, total size, alignment).
 * 2. A pre-compiled object of default values in their final numeric form (`compiledDefaults`).
 * 3. A set of frozen constants for enums and bitmasks (`constants`).
 * 4. A pre-compiled array of `mutatorFactories`—functions that know how to create runtime mutators for the component's properties.
 *
 * ---
 * ### DEV-NOTE: The Architectural Blueprint Compiler
 * This service is the authority for the **one-time, startup schema compilation process**.
 * Its sole responsibility is to read a static `schema`, calculate its memory layout,
 * and pre-compile all necessary metadata, including constants and mutator factory functions.
 * It acts as a client of the stateless `ComponentInterpreter` to process `default` values
 * into their raw, engine-friendly format. The `componentInfo` object it produces is the
 * definitive blueprint used by all other parts of the engine.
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
		// Pass componentName to _parse so it can be stored in componentInfo for TypeProcessors
		const componentInfo = this._parse(componentName, schema, typeID, constants)
		this._compileDefaults(componentInfo, compiledDefaults)
		return { componentInfo, constants, compiledDefaults }
	}

	// --- Stage 1: Parsing Logic (from former SchemaParser.js) ---

	/**
	 * Parses a component's schema into a structured information object.
	 * @param {Function} ComponentClass - The component class.
	 * @param {object} schema - The component's schema object.
	 * @param {number} typeID - The component's type ID.
	 * @param {object} constants - The object to populate with compiled constants (e.g., enums).
	 * @returns {object} The parsed component information object.
	 * @private
	 */
	_parse(componentName, schema, typeID, constants) {
		const componentInfo = {
			typeID,
			componentName, // Store componentName here for TypeProcessors to access
			propOrder: [],
			explicitSchemaKeys: [], // User-defined schema keys (sorted), used by reconstruct to find explicit properties like flat_array/rpn
			schemaDefs: {}, // High-level schema info for interpretation/reconstruction
			propLayout: {}, //
			byteSize: 0, //
			alignment: 0, //
			shorthandProp: null, // Explicitly marked shorthand target property name
			isTrackable: !!schema.meta?.isTrackable, 
		}
		// Filter out the 'meta' block before processing properties.
		const schemaKeys = Object.keys(schema).filter(key => key !== 'meta');

		if (schema === undefined || schemaKeys.length === 0) {
			return componentInfo
		}

		// Sort properties by storage size descending (largest first) to minimize alignment padding.
		// Special properties (flat_array _count) are appended last and excluded from sorting.
		schemaKeys.sort((a, b) => getPropByteSize(schema[b]) - getPropByteSize(schema[a]))
		componentInfo.explicitSchemaKeys = [...schemaKeys]
		const implicitKeys = []
		for (const propName of schemaKeys) {
			const propDefinition = schema[propName]
			this._parseProperty(propName, propDefinition, componentInfo, implicitKeys, componentName, constants)
		}

		componentInfo.propOrder = [...new Set(componentInfo.propOrder)]

		// Determine the alignment for the entire component based on its largest member.
		let maxAlignment = 0
		for (const key of componentInfo.propOrder) {
			const prop = componentInfo.propLayout[key]
			if (!prop) continue
			const propAlignment = prop.alignment || prop.arrayConstructor.BYTES_PER_ELEMENT
			//console.log(`[SchemaCompiler] ${componentName}.${key}: offset=${prop.offset}, size=${prop.arrayConstructor.BYTES_PER_ELEMENT}, alignment=${propAlignment}`);
			maxAlignment = Math.max(maxAlignment, propAlignment)
		}
		componentInfo.alignment = maxAlignment

		// Identify explicit shorthand target (property marked with shorthand: true)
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

		return componentInfo
	}

	_parseProperty(propName, definitionObject, componentInfo, implicitKeys, componentName, constants) {
		// With the new explicit format, propDefinition is always the definition object.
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
				const numValues = definitionObject.of.length
				const maxFlags = type === 'bitmask' ? numValues : 0
				if (maxFlags <= 8 || numValues <= 256) {
					definitionObject.storageType = 'u8'
				} else if (maxFlags <= 16 || numValues <= 65536) {
					definitionObject.storageType = 'u16'
				} else {
					definitionObject.storageType = 'u32'
				}
			}
		}

		componentInfo.schemaDefs[propName] = { ...definitionObject, originalKey: propName }
		const handler = TypeProcessors[type]

		if (handler?.parse) {
			// Pass the definition object directly to the handler.
			handler.parse(propName, definitionObject, componentInfo, implicitKeys, componentName, constants)
		} else {
			// Now that all types are in the handler map, this fallback is no longer needed.
			throw new Error(`SchemaCompiler: Invalid or unsupported type '${type}' for ${componentName}.${propName}.`)
		}
	}

	// --- Stage 2: Default Value Compilation ---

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

		// Interpret the high-level default values (like 'IDLE' for an enum) into their
		// raw, numeric equivalents using the single source of truth for this logic.
		const interpretedDefaults = interpret(componentInfo.typeID, defaultValues)
		Object.assign(compiledDefaults, interpretedDefaults)
	}
}

export const schemaCompiler = new SchemaCompiler()
