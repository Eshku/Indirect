/**
 * Public registry for component schema property types.
 *
 * This is the single extension point for adding new schema types. Call
 * `schemaTypeRegistry.registerType(typeName, typeSpec)` to teach the schema compiler
 * and the data interpreter how to handle a new type.
 *
 * Each type spec owns two concerns:
 *   1. Compile-time memory layout      (SchemaCompiler)
 *   2. Runtime data transformation     (ComponentInterpreter)
 *
 * - `interpret`   : high-level "designer-friendly" value -> raw engine-friendly value   (write path)
 * - `reconstruct`: raw engine-friendly value -> high-level "designer-friendly" value    (read path)
 *
 * Types that own multiple storage slots (e.g. `flat_array`, `rpn`) are "compound" and
 * provide `interpretCompound` / `reconstructCompound` instead of the scalar handlers.
 *
 * The `context` object passed to every handler is the contract surface exposed to type
 * authors. It contains everything a type needs to transform values without importing
 * manager internals.
 */

import { TYPED_ARRAY_MAP, componentNames, componentNameToTypeID } from './ComponentSchema.js'
const { stringInterningTable } = await import(`@indirect/StringInterningTable.js`)
const { PhysicsLayers } = await import(`@managers/PhysicsManager/PhysicsLayers.js`)
const { compileFormulaToRPN } = await import(`@core/Algorithms/FormulaParser.js`)

const getTypedArrayConstructor = type => TYPED_ARRAY_MAP[type] || null

/**
 * Aligns `componentInfo.byteSize` to `alignment`, mutating byteSize in place.
 * Returns the aligned offset for the next property.
 */
const alignOffset = (componentInfo, alignment) => {
	if (alignment > 0 && componentInfo.byteSize % alignment !== 0) {
		componentInfo.byteSize += alignment - (componentInfo.byteSize % alignment)
	}
	return componentInfo.byteSize
}

/**
 * Registers the SoA memory layout for a scalar (single-slot) property.
 * @param {Function} arrayConstructor - The TypedArray constructor for this storage type.
 */
const scalarLayout = arrayConstructor => (propName, definition, componentInfo, implicitKeys, componentName, constants) => {
	const alignment = arrayConstructor.BYTES_PER_ELEMENT
	const offset = alignOffset(componentInfo, alignment)
	componentInfo.propLayout[propName] = {
		type: definition.type,
		alignment,
		arrayConstructor,
		readMethod: `get${arrayConstructor.name.replace('Array', '')}`,
		offset,
	}
	componentInfo.propOrder.push(propName)
	componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT
}

let RPN_CONFIG = null
function getRpnConfig() {
	if (RPN_CONFIG) return RPN_CONFIG
	const RPN_OP = { PUSH_LITERAL: -1, PUSH_BASE: -2, PUSH_STAT: -3, ADD: -4, SUBTRACT: -5, MULTIPLY: -6, DIVIDE: -7 }
	const STAT_MAP = { STR: 0, DEX: 1, INT: 2, VIT: 3 }
	RPN_CONFIG = {
		RPN_OP,
		FORMULA_PARSER_CONFIG: {
			opcodes: RPN_OP,
			variables: {
				BASE: [RPN_OP.PUSH_BASE],
				STR: [RPN_OP.PUSH_STAT, STAT_MAP.STR],
				DEX: [RPN_OP.PUSH_STAT, STAT_MAP.DEX],
				INT: [RPN_OP.PUSH_STAT, STAT_MAP.INT],
				VIT: [RPN_OP.PUSH_STAT, STAT_MAP.VIT],
			},
			operators: {
				'+': { precedence: 1, opcode: RPN_OP.ADD },
				'-': { precedence: 1, opcode: RPN_OP.SUBTRACT },
				'*': { precedence: 2, opcode: RPN_OP.MULTIPLY },
				'/': { precedence: 2, opcode: RPN_OP.DIVIDE },
			},
		},
	}
	return RPN_CONFIG
}

/**
 * A `typeSpec` describes how a schema property type is compiled and transformed.
 *
 * Each registered type owns two concerns:
 *   1. Compile-time memory layout      (SchemaCompiler)
 *   2. Runtime data transformation     (ComponentInterpreter)
 *
 * @property {string} storageType - A key into `TYPED_ARRAY_MAP` (e.g. `'u32'`, `'f64'`),
 *   or `'virtual'` when the type owns no single storage slot (compound types such as
 *   `flat_array` / `rpn` that create sub-properties instead).
 * @property {function(definition):number} byteSize - Returns the byte size of one value,
 *   used for sort-order and alignment during compilation.
 * @property {function} compile(propName, definition, componentInfo, implicitKeys, componentName, constants)
 *   - Compile-time layout. Registers `propLayout`/`propOrder`/`byteSize` and populates
 *   `schemaDefs[propName]` with metadata the transforms need (e.g. `itemRepresentation`,
 *   `flagMap`, `enumMap`). Mutates `componentInfo` in place.
 * @property {function} interpret(value, rep, context) - Write path: high-level value ->
 *   raw scalar value. `value` is the designer-friendly input (e.g. a string).
 *   Called per scalar property.
 * @property {function} reconstruct(rawValue, rep, context) - Read path: raw scalar value ->
 *   high-level value. `rawValue` is the engine-friendly input (e.g. a number).
 *   Return `undefined` to skip setting the key.
 *
 * > Note: `value` and `rawValue` use different names intentionally — they represent
 * > semantically different inputs. `value` is high-level input to interpret;
 * > `rawValue` is raw storage input to reconstruct. Parameter names are positional,
 * > so callers pass them in the order defined by the typeSpec contract.
 *
 * The `context` object passed to every handler contains everything a type author
 * needs to transform values without importing manager internals:
 *   componentInfo, typeID, internString, getString, resolveComponentId,
 *   resolveComponentName, resolvePhysicsGroup, toBigInt, compileFormulaToRPN,
 *   rpnConfig.
 *
 * @property {boolean} [isCompound] - `true` when the type owns multiple sub-properties
 *   rather than a single storage slot (e.g. `flat_array`, `rpn`). Compound types use
 *   `interpretCompound` / `reconstructCompound` instead of `interpret` / `reconstruct`.
 * @property {function} [interpretCompound(value, rep, rawData, context)] - Write path
 *   (compound only): writes sub-properties onto `rawData`; returns extra schemaDef keys
 *   to push onto the iteration loop for further processing (used by `rpn` so its
 *   `*_rpnStream` etc. get unrolled by `flat_array`).
 * @property {function} [reconstructCompound(rawData, rep, context)] - Read path
 *   (compound only): reads sub-properties and reassembles the high-level value
 *   (`undefined` = skip, e.g. virtual `rpn`).
 * @property {function} [isSubProp(key, schemaDefs)] - `true` if `key` is a numbered or
 *   `_count` sub-property of this compound type (used by reconstruct to skip sub-props).
 * @property {string} [order] - Controls where this type's sub-properties land in
 *   `componentInfo.propOrder` relative to other explicit properties. `'adjacent'` (default)
 *   keeps sub-properties right after the parent property. `'first'` moves them to the
 *   start of propOrder. `'last'` moves them to the end. Only meaningful for compound types.
 */

/**
 * Registry of schema types.
 */
export class SchemaTypeRegistry {
	constructor() {
		this._types = new Map()
	}

	register(name, spec) {
		if (typeof name !== 'string' || !name) {
			throw new Error('SchemaTypeRegistry: type name must be a non-empty string.')
		}
		if (!spec || typeof spec !== 'object') {
			throw new Error(`SchemaTypeRegistry: spec for "${name}" must be an object.`)
		}
		if (typeof spec.storageType !== 'string') {
			throw new Error(
				`SchemaTypeRegistry: "${name}" spec.storageType must be a string (a TYPED_ARRAY_MAP key or 'virtual').`,
			)
		}
		if (typeof spec.compile !== 'function') {
			throw new Error(`SchemaTypeRegistry: "${name}" spec.compile must be a function.`)
		}
		if (this._types.has(name)) {
			throw new Error(`SchemaTypeRegistry: type "${name}" is already registered.`)
		}
		this._types.set(name, spec)
		return this
	}

	get(name) {
		return this._types.get(name)
	}

	has(name) {
		return this._types.has(name)
	}

	registerType(name, spec) {
		return this.register(name, spec)
	}

	/**
	 * Builds the transform context handed to every interpret / reconstruct / compound handler.
	 */
	buildContext(info, typeID) {
		return {
			componentInfo: info,
			typeID,
			internString: stringInterningTable.intern.bind(stringInterningTable),
			getString: stringInterningTable.get.bind(stringInterningTable),
			resolveComponentId: name => {
				const typeId = componentNameToTypeID.get(String(name).toLowerCase())
				if (typeId === undefined) {
					console.warn(`SchemaTypeRegistry: Unknown component name "${name}".`)
					return 0
				}
				return typeId
			},
			resolveComponentName: id => componentNames[id],
			resolvePhysicsGroup: name => {
				if (name in PhysicsLayers) return PhysicsLayers[name]
				throw new Error(`SchemaTypeRegistry: Unknown physics group "${name}".`)
			},
			toBigInt: value => BigInt(value || 0),
			compileFormulaToRPN,
			rpnConfig: getRpnConfig(),
		}
	}
}

export const schemaTypeRegistry = new SchemaTypeRegistry()

// ---------------------------------------------------------------------------
// Built-in type registrations
// ---------------------------------------------------------------------------

// Primitive storage types map 1:1 to a TypedArray. Interpret/reconstruct are
// identity because values are already raw numbers.
// Types below get custom specs (string/entity/physicsGroup/component), so they
// are intentionally skipped here to avoid duplicate registration.
const CUSTOM_SPEC_TYPES = new Set(['string', 'entity', 'physicsGroup', 'component', 'boolean'])
for (const typeName of Object.keys(TYPED_ARRAY_MAP)) {
	if (CUSTOM_SPEC_TYPES.has(typeName)) continue
	const arrayConstructor = TYPED_ARRAY_MAP[typeName]

	schemaTypeRegistry.register(typeName, {
		storageType: typeName,
		byteSize: () => arrayConstructor.BYTES_PER_ELEMENT,
		compile: scalarLayout(arrayConstructor),
		interpret: value => value,
		reconstruct: rawValue => rawValue,
		isCompound: false,
	})
}

// --- string (stored as u32, interned) ---
schemaTypeRegistry.register('string', {
	storageType: 'u32',
	byteSize: () => Uint32Array.BYTES_PER_ELEMENT,
		compile: scalarLayout(getTypedArrayConstructor('u32')),
		interpret: (value, rep, context) => context.internString(value), 
		reconstruct: (rawValue, rep, context) => context.getString(rawValue),
		isCompound: false,
	})

// --- physicsGroup (stored as u32, looked up by name) ---
schemaTypeRegistry.register('physicsGroup', {
	storageType: 'u32',
	byteSize: () => Uint32Array.BYTES_PER_ELEMENT,
	compile: scalarLayout(getTypedArrayConstructor('u32')),
	interpret: (value, rep, context) => {
		if (typeof value !== 'string') {
			throw new Error(
				`ComponentInterpreter: Invalid physics group for property "${rep.originalKey}" of component "${context.componentInfo.componentName}". ` +
					`Expected a string (e.g. "PLAYER"), got "${typeof value}".`,
			)
		}
		if (value in PhysicsLayers) return PhysicsLayers[value]
		throw new Error(
			`ComponentInterpreter: Unknown physics group "${value}" for property "${rep.originalKey}" of component "${context.componentInfo.componentName}".`,
		)
	},
	reconstruct: rawValue => rawValue,
	isCompound: false,
})

// --- component (stored as u16, name <-> id) ---
schemaTypeRegistry.register('component', {
	storageType: 'u16',
	byteSize: () => Uint16Array.BYTES_PER_ELEMENT,
	compile: scalarLayout(getTypedArrayConstructor('u16')),
	interpret: (value, rep, context) => {
		const typeId = context.resolveComponentId(value)
		if (typeId === 0 && !componentNameToTypeID.has(String(value).toLowerCase())) {
			console.warn(`ComponentInterpreter: Unknown component name "${value}" for property "${rep.originalKey}".`)
		}
		return typeId
	},
	reconstruct: (rawValue, rep, context) => context.resolveComponentName(rawValue),
	isCompound: false,
})

// --- boolean (stored as u8) ---
schemaTypeRegistry.register('boolean', {
	storageType: 'u8',
	byteSize: () => Uint8Array.BYTES_PER_ELEMENT,
	compile: scalarLayout(getTypedArrayConstructor('u8')),
	interpret: value => (value ? 1 : 0),
	reconstruct: rawValue => rawValue,
	isCompound: false,
})

// --- entity (stored as u64/BigUint64) ---
schemaTypeRegistry.register('entity', {
	storageType: 'u64',
	byteSize: () => BigUint64Array.BYTES_PER_ELEMENT,
	compile: scalarLayout(getTypedArrayConstructor('u64')),
	interpret: (value, rep, context) => context.toBigInt(value),
	reconstruct: rawValue => rawValue,
	isCompound: false,
})

// --- enum (stored as indexed integer) ---
schemaTypeRegistry.register('enum', {
	storageType: 'u8',
	byteSize: definition => {
		const arrayConstructor = getTypedArrayConstructor(definition.storageType)
		return arrayConstructor ? arrayConstructor.BYTES_PER_ELEMENT : 0
	},
	compile(propName, definition, componentInfo, implicitKeys, componentName, constants) {
		const storageType = definition.storageType || 'u8'
		const { of: enumMap } = definition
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
		const alignment = arrayConstructor.BYTES_PER_ELEMENT
		const offset = alignOffset(componentInfo, alignment)
		componentInfo.propLayout[propName] = { type: storageType, alignment, arrayConstructor, readMethod, offset }
		componentInfo.propOrder.push(propName)
		componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT
		componentInfo.schemaDefs[propName].enumMap = enumMap
		componentInfo.schemaDefs[propName].valueMap = valueMap
		constants[propName.toUpperCase()] = Object.freeze(enumMap)
	},
	interpret: rawValue => rawValue,
	reconstruct: rawValue => rawValue,
	isCompound: false,
})

// --- bitmask (stored as bitfield integer) ---
schemaTypeRegistry.register('bitmask', {
	storageType: 'u8',
	byteSize: definition => {
		const arrayConstructor = getTypedArrayConstructor(definition.storageType)
		return arrayConstructor ? arrayConstructor.BYTES_PER_ELEMENT : 0
	},
	compile(propName, definition, componentInfo, implicitKeys, componentName, constants) {
		const storageType = definition.storageType || 'u8'
		const { of: flagMap } = definition
		const arrayConstructor = getTypedArrayConstructor(storageType)
		if (typeof flagMap !== 'object' || flagMap === null || Array.isArray(flagMap)) {
			throw new Error(
				`SchemaCompiler: 'of' for bitmask ${componentName}.${propName} must be an object map of flags to integer values.`,
			)
		}
		const readMethod = `get${arrayConstructor.name.replace('Array', '')}`
		const alignment = arrayConstructor.BYTES_PER_ELEMENT
		const offset = alignOffset(componentInfo, alignment)
		componentInfo.propLayout[propName] = { type: storageType, alignment, arrayConstructor, readMethod, offset }
		componentInfo.propOrder.push(propName)
		componentInfo.byteSize += arrayConstructor.BYTES_PER_ELEMENT
		componentInfo.schemaDefs[propName].flagMap = flagMap
		constants[propName.toUpperCase()] = Object.freeze(flagMap)
	},
	interpret: rawValue => rawValue,
	reconstruct: rawValue => rawValue,
	isCompound: false,
})

// --- flat_array (compound: flattened into numbered sub-slots + a _count slot) ---
schemaTypeRegistry.register('flat_array', {
	storageType: 'virtual',
	byteSize: definition => {
		const { of, capacity, length } = definition
		const len = capacity ?? length
		if (!len || len <= 0) return 0
		let itemType = typeof of === 'string' ? of : (of && of.type) || 'u32'
		const arrayConstructor = getTypedArrayConstructor(itemType)
		return arrayConstructor ? arrayConstructor.BYTES_PER_ELEMENT * len : 0
	},
	compile(propName, definition, componentInfo, implicitKeys, componentName, constants) {
		const { of, capacity, lengthProperty: userDefinedLengthProp } = definition
		const len = capacity ?? definition.length

		if (!of) {
			throw new Error(`SchemaCompiler: flat_array schema for ${componentName}.${propName} must have an 'of' property.`)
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
		let itemRepresentation = { ...itemSchema }
		itemRepresentation.originalType = itemSchema.type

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
			case 'enum': {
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
			}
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

		const lengthPropName = userDefinedLengthProp || `${propName}_count`
		componentInfo.schemaDefs[propName].lengthProperty = lengthPropName
		if (componentInfo.propOrder.indexOf(lengthPropName) === -1) {
			const lenPropType = 'u8'
			const lenArrayConstructor = getTypedArrayConstructor(lenPropType)
			componentInfo.propLayout[lengthPropName] = {
				type: lenPropType,
				alignment: lenArrayConstructor.BYTES_PER_ELEMENT,
				arrayConstructor: lenArrayConstructor,
				readMethod: `get${lenArrayConstructor.name.replace('Array', '')}`,
				offset: alignOffset(componentInfo, lenArrayConstructor.BYTES_PER_ELEMENT),
				propName: lengthPropName,
			}
			componentInfo.propOrder.push(lengthPropName)
			implicitKeys.push(lengthPropName)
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
	interpretCompound(value, rep, rawData, context) {
		const sourceArray = value || []
		const liveLength = Math.min(sourceArray.length, rep.capacity)
		const itemRep = rep.itemRepresentation
		const baseName = rep.originalKey
		for (let i = 0; i < rep.capacity; i++) {
			const key = `${baseName}${i}`
			if (i < liveLength) {
				let interpretedValue = sourceArray[i] ?? 0
				if (itemRep.originalType === 'string' && typeof interpretedValue === 'string') {
					interpretedValue = context.internString(interpretedValue)
				} else if (itemRep.originalType === 'component' && typeof interpretedValue === 'string') {
					const typeId = context.resolveComponentId(interpretedValue)
					if (typeId === 0 && !componentNameToTypeID.has(String(interpretedValue).toLowerCase())) {
						console.warn(`ComponentInterpreter: Unknown component name "${interpretedValue}" in flat_array.`)
					}
					interpretedValue = typeId
				} else if (itemRep.originalType === 'entity') {
					interpretedValue = context.toBigInt(interpretedValue)
				}
				rawData[key] = interpretedValue
			} else {
				rawData[key] = 0
			}
		}
		rawData[rep.lengthProperty] = liveLength
		return []
	},
	reconstructCompound(rawData, rep, context) {
		const sourceArray = []
		const len = rawData[rep.lengthProperty]
		const itemRep = rep.itemRepresentation
		const baseName = rep.originalKey
		for (let i = 0; i < len; i++) {
			const value = rawData[`${baseName}${i}`]
			let reconstructedValue = value
			if (itemRep.originalType === 'string') {
				reconstructedValue = context.getString(value)
			} else if (itemRep.originalType === 'component') {
				reconstructedValue = context.resolveComponentName(value)
			} else if (itemRep.originalType === 'entity') {
				reconstructedValue = value
			}
			sourceArray.push(reconstructedValue)
		}
		return sourceArray
	},
	isSubProp: (key, schemaDefs) => {
		for (const parentName of Object.keys(schemaDefs)) {
			const parentRep = schemaDefs[parentName]
			if (parentRep && parentRep.type === 'flat_array' && key.startsWith(parentName)) {
				const suffix = key.slice(parentName.length)
				if (/^\d+$/.test(suffix) || suffix === '_count') {
					return true
				}
			}
		}
		return false
	},
	isCompound: true,
	order: 'adjacent',
})

// --- rpn (compound, virtual: creates _rpnStream / _formulaStarts / _formulaLengths sub-flat_arrays) ---
schemaTypeRegistry.register('rpn', {
	storageType: 'virtual',
	byteSize: () => 0,
	compile(propName, definition, componentInfo, implicitKeys, componentName, constants) {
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

		const flatArrayHandler = schemaTypeRegistry.get('flat_array')
		flatArrayHandler.compile(streamPropName, streamPropDef, componentInfo, implicitKeys, componentName)
		componentInfo.schemaDefs[propName].streamLengthProperty = `${propName}_rpnStream_count`

		flatArrayHandler.compile(startsPropName, startsPropDef, componentInfo, implicitKeys, componentName)
		flatArrayHandler.compile(lengthsPropName, lengthsPropDef, componentInfo, implicitKeys, componentName)

		implicitKeys.push(streamPropName, startsPropName, lengthsPropName)
	},
	interpretCompound(propValue, rep, rawData, context) {
		const { FORMULA_PARSER_CONFIG } = context.rpnConfig
		const { streamProperty, startsProperty, lengthsProperty, instanceCapacity } = rep
		const rpnStream = []
		const formulaStarts = []
		const formulaLengths = []
		const liveLength = Math.min(propValue.length, instanceCapacity)
		for (let i = 0; i < liveLength; i++) {
			const rpn = propValue[i] ? context.compileFormulaToRPN(propValue[i], FORMULA_PARSER_CONFIG) : []
			formulaStarts.push(rpn.length > 0 ? rpnStream.length : -1)
			formulaLengths.push(rpn.length)
			rpnStream.push(...rpn)
		}
		rawData[streamProperty] = rpnStream
		rawData[startsProperty] = formulaStarts
		rawData[lengthsProperty] = formulaLengths
		return [streamProperty, startsProperty, lengthsProperty]
	},
	reconstructCompound: () => undefined,
	isSubProp: (key, schemaDefs) => {
		for (const parentName of Object.keys(schemaDefs)) {
			const parentRep = schemaDefs[parentName]
			if (parentRep && parentRep.type === 'flat_array' && key.startsWith(parentName)) {
				const suffix = key.slice(parentName.length)
				if (/^\d+$/.test(suffix) || suffix === '_count') {
					return true
				}
			}
		}
		return false
	},
	isCompound: true,
	order: 'adjacent',
})
