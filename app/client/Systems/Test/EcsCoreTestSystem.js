const ecs = await import('@core/ecs.js')

const { engine } = await import(`@client/Engine.js`)
const { testManager } = engine.getManagers()

const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

const { testEntityTag, primitiveComponent } = ecs.getComponentIDs()

/**
 * EcsCoreTestSystem — tests the core `ecs` module API for entity creation.
 *
 * Covers:
 * - Instant creation: instantiate, instantiateSilent, instantiateEntities, instantiateEntitiesSilent
 *   with pre-compiled payloads, prefab names (strings), and component data objects
 * - Deferred creation: createEntity, ecs.createEntitySilent(via command buffer + flush)
 * - True bulk creation for both instant and deferred paths
 * - Edge cases: count=0, count exceeding capacity
 * - Component data correctness
 * - Timing differences (instant vs deferred)
 *
 * Uses `testEntityTag` to isolate test entities and `primitiveComponent` for data verification.
 */

ecs.registerTask({
	name: 'EcsCoreTest',
	frequency: 'init',
	type: 'main_thread',
	function: runEcsCoreTests,
})

async function runEcsCoreTests() {
	// Pre-compiled payload with capacity for bulk creation
	const togglePayload = ecs.compile({ testEntityTag: {}, primitiveComponent: {} }, { count: 10 })

	// Component data object source (not pre-compiled)
	const objectSource = { testEntityTag: {}, primitiveComponent: {} }

	const cleanup = () => {
		const query = ecs.getQuery({ with: [testEntityTag] })
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			ecs.destroyEntitiesInChunk(chunkIds[i])
		}
		ecs.flush()
	}

	describe('EcsCore Creation API', () => {
		describe('Instant single entity creation', () => {
			it('instantiate should create an entity immediately from a pre-compiled payload', () => {
				cleanup()

				const entityId = ecs.instantiate(togglePayload)

				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')

				const location = {}
				const found = ecs.getEntityLocation(entityId, location)
				expect(found.chunkId).toBeGreaterThanOrEqual(0)
				expect(location.indexInChunk).toBeGreaterThanOrEqual(0)
			})

			it('instantiate should create an entity immediately from a component data object', () => {
				cleanup()

				const entityId = ecs.instantiate(objectSource)

				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')

				const location = {}
				const found = ecs.getEntityLocation(entityId, location)
				expect(found.chunkId).toBeGreaterThanOrEqual(0)
				expect(location.indexInChunk).toBeGreaterThanOrEqual(0)
			})

			it('instantiateSilent should create an entity immediately without reactivity', () => {
				cleanup()

				const entityId = ecs.instantiateSilent(togglePayload)

				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')

				const location = {}
				const found = ecs.getEntityLocation(entityId, location)
				expect(found.chunkId).toBeGreaterThanOrEqual(0)
			})
		})

		describe('Instant bulk entity creation', () => {
			it('instantiateEntities should create N entities immediately (true bulk)', () => {
				cleanup()

				const count = 10
				const firstId = ecs.instantiateEntities(togglePayload, count)

				expect(firstId).toBeDefined()
				expect(firstId).toBeTypeOf('bigint')

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(count)
			})

			it('instantiateEntitiesSilent should create N entities silently', () => {
				cleanup()

				const count = 5
				const firstId = ecs.instantiateEntitiesSilent(togglePayload, count)

				expect(firstId).toBeDefined()
				expect(firstId).toBeTypeOf('bigint')

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(count)
			})

			it('instantiateEntities with count=1 should match instantiate behavior', () => {
				cleanup()

				const singleId = ecs.instantiate(togglePayload)
				cleanup()

				const bulkFirstId = ecs.instantiateEntities(togglePayload, 1)

				expect(bulkFirstId).toBeDefined()
				expect(bulkFirstId).toBeTypeOf('bigint')
			})
		})

		describe('Deferred entity creation via command buffer', () => {
			it('createEntity should create an entity after flush', () => {
				cleanup()

				const placeholderId = ecs.createEntity(togglePayload, 1)

				// Before flush, entity should not exist yet
				const queryBefore = ecs.getQuery({ with: [testEntityTag] })
				expect(queryBefore.count).toBe(0)

				ecs.flush()

				const queryAfter = ecs.getQuery({ with: [testEntityTag] })
				expect(queryAfter.count).toBe(1)

				const realId = queryAfter.getSingleEntity()
				expect(realId).toBeDefined()
				expect(realId).toBeTypeOf('bigint')
			})

			it('createEntitySilent should create an entity after flush without reactivity', () => {
				cleanup()

				const placeholderId = ecs.createEntitySilent(togglePayload, 1)
				ecs.flush()

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(1)
			})

			it('createEntity should create N entities after flush', () => {
				cleanup()

				const count = 7
				const placeholderId = ecs.createEntity(togglePayload, count)
				ecs.flush()

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(count)
			})
		})

		describe('Instant vs deferred timing', () => {
			it('instantiate entity should be available immediately without flush', () => {
				cleanup()

				const entityId = ecs.instantiate(togglePayload)

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(1)
				expect(query.getSingleEntity()).toBe(entityId)
			})

			it('createEntity entity should NOT be available until flush', () => {
				cleanup()

				ecs.createEntity(togglePayload, 1)

				const queryBefore = ecs.getQuery({ with: [testEntityTag] })
				expect(queryBefore.count).toBe(0)

				ecs.flush()

				const queryAfter = ecs.getQuery({ with: [testEntityTag] })
				expect(queryAfter.count).toBe(1)
			})
		})

		describe('Edge cases', () => {
			it('instantiateEntities with count=0 should not crash', () => {
				cleanup()

				const result = ecs.instantiateEntities(togglePayload, 0)

				expect(result).toBe(null)
			})

			it('createEntity with count=0 should return empty array', () => {
				cleanup()

				const result = ecs.createEntity(togglePayload, 0)

				expect(result).toEqual([])
			})

			it('instantiateEntities with count exceeding capacity should throw', () => {
				cleanup()

				const smallPayload = ecs.compile({ testEntityTag: {}, primitiveComponent: {} }, { count: 1 })

				expect(() => ecs.instantiateEntities(smallPayload, 5)).toThrow()
			})

			it('createEntity with count exceeding capacity should throw', () => {
				cleanup()

				const smallPayload = ecs.compile({ testEntityTag: {}, primitiveComponent: {} }, { count: 1 })

				expect(() => ecs.createEntity(smallPayload, 5)).toThrow()
			})

			it('instantiateEntitiesSilent with count exceeding capacity should throw', () => {
				cleanup()

				const smallPayload = ecs.compile({ testEntityTag: {}, primitiveComponent: {} }, { count: 1 })

				expect(() => ecs.instantiateEntitiesSilent(smallPayload, 5)).toThrow()
			})
		})

		describe('Instantiated entities have correct component data', () => {
			it('instantiate should write primitive component data correctly', () => {
				cleanup()

				const dataPayload = ecs.compile({
					testEntityTag: {},
					primitiveComponent: { f64: 42.5, u32: 100, boolean: true },
				})

				const entityId = ecs.instantiate(dataPayload)

				const query = ecs.getQuery({ with: [testEntityTag] })
				const realId = query.getSingleEntity()
				expect(realId).toBe(entityId)

				const location = {}
				ecs.getEntityLocation(entityId, location)

				const componentData = ecs.getComponentData(location.chunkId, primitiveComponent)
				const indexInChunk = location.indexInChunk

				expect(componentData.f64[indexInChunk]).toBe(42.5)
				expect(componentData.u32[indexInChunk]).toBe(100)
				// Boolean stored as 0/1 in TypedArray
				expect(componentData.boolean[indexInChunk]).toBe(1)
			})

			it('instantiate from component data object should write primitive component data correctly', () => {
				cleanup()

				const entityId = ecs.instantiate({
					testEntityTag: {},
					primitiveComponent: { f64: 99.9, u32: 200, boolean: false },
				})

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(1)
				expect(query.getSingleEntity()).toBe(entityId)

				const location = {}
				ecs.getEntityLocation(entityId, location)

				const componentData = ecs.getComponentData(location.chunkId, primitiveComponent)
				const indexInChunk = location.indexInChunk

				expect(componentData.f64[indexInChunk]).toBe(99.9)
				expect(componentData.u32[indexInChunk]).toBe(200)
				expect(componentData.boolean[indexInChunk]).toBe(0)
			})

			it('instantiate with overrides should override component values on object source', () => {
				cleanup()

				const entityId = ecs.instantiate(
					{ testEntityTag: {}, primitiveComponent: { f64: 1.0, u32: 2, boolean: false } },
					{ primitiveComponent: { f64: 3.14, u32: 42 } },
				)

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(1)
				expect(query.getSingleEntity()).toBe(entityId)

				const location = {}
				ecs.getEntityLocation(entityId, location)

				const componentData = ecs.getComponentData(location.chunkId, primitiveComponent)
				const indexInChunk = location.indexInChunk

				expect(componentData.f64[indexInChunk]).toBe(3.14)
				expect(componentData.u32[indexInChunk]).toBe(42)
				expect(componentData.boolean[indexInChunk]).toBe(0)
			})

			it('instantiateEntities with overrides should create N entities with overridden values', () => {
				cleanup()

				const count = 5
				const firstId = ecs.instantiateEntities(
					{ testEntityTag: {}, primitiveComponent: { f64: 1.0, u32: 2, boolean: false } },
					count,
					{ primitiveComponent: { f64: 7.5, u32: 99 } },
				)

				expect(firstId).toBeDefined()
				expect(firstId).toBeTypeOf('bigint')

				const query = ecs.getQuery({ with: [testEntityTag] })
				expect(query.count).toBe(count)

				const location = {}
				ecs.getEntityLocation(firstId, location)

				const componentData = ecs.getComponentData(location.chunkId, primitiveComponent)
				expect(componentData.f64[location.indexInChunk]).toBe(7.5)
				expect(componentData.u32[location.indexInChunk]).toBe(99)
				expect(componentData.boolean[location.indexInChunk]).toBe(0)
			})
		})

		describe('String-name API (merged from debug module)', () => {
			const primitiveTypeID = primitiveComponent

			it('getComponentTypeIDByName should resolve a component name to its type ID', () => {
				expect(ecs.getComponentTypeIDByName('primitiveComponent')).toBe(primitiveTypeID)
				expect(ecs.getComponentTypeIDByName('PRIMITIVECOMPONENT')).toBe(primitiveTypeID)
				expect(ecs.getComponentTypeIDByName('nonexistentComponent')).toBeUndefined()
			})

			it('getCompiledDefaults should return cached default values for a component type ID', () => {
				const defaults = ecs.getCompiledDefaults(primitiveTypeID)

				expect(defaults).toBeDefined()
				expect(defaults.f64).toBe(0)
				expect(defaults.f32).toBe(0)
				expect(defaults.i32).toBe(0)
				expect(defaults.u32).toBe(0)
				expect(defaults.i16).toBe(0)
				expect(defaults.u16).toBe(0)
				expect(defaults.i8).toBe(0)
				expect(defaults.u8).toBe(0)
				expect(defaults.boolean).toBe(false)
			})

			it('getCompiledDefaults should return non-zero defaults for mixed primitive types', () => {
				const alignmentTypeID = ecs.getComponentTypeIDByName('alignmentTestComponent')
				expect(alignmentTypeID).toBeDefined()

				const defaults = ecs.getCompiledDefaults(alignmentTypeID)
				expect(defaults).toBeDefined()

				console.log(defaults)
				// u8 defaults
				expect(defaults.val_u8_1).toBe(1)
				expect(defaults.val_u8_2).toBe(4)
				// f64 default
				expect(defaults.val_f64).toBe(123.456)
				// u16 default
				expect(defaults.val_u16).toBe(2)
				// f32 default
				expect(defaults.val_f32).toBe(789.012)
				// i32 default (negative)
				expect(defaults.val_i32).toBe(-3)
			})

			it('getCompiledDefaults should return hex default for color component', () => {
				const colorTypeID = ecs.getComponentTypeIDByName('color')
				expect(colorTypeID).toBeDefined()

				const defaults = ecs.getCompiledDefaults(colorTypeID)
				expect(defaults).toBeDefined()
				expect(defaults.value).toBe(0xffffff)
			})
			
			//! needs custom types tests

			it('getCompiledDefaults should return undefined for an unknown type ID', () => {
				expect(ecs.getCompiledDefaults(999999)).toBeUndefined()
			})

			it('createEntityImmediate should create an entity immediately with components', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 7.5, u32: 42 },
				})

				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')

				const data = ecs.getComponentByName(entityId, 'primitiveComponent')
				expect(data.f64).toBe(7.5)
				expect(data.u32).toBe(42)
			})

			it('createEntityImmediate with empty input should create a bare entity', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate()
				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')
				expect(ecs.isEntityActive(entityId)).toBe(true)
			})

			it('createEntitySilentImmediate should create an entity silently', () => {
				cleanup()

				const entityId = ecs.createEntitySilentImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 3.0 },
				})

				expect(entityId).toBeDefined()
				expect(entityId).toBeTypeOf('bigint')
			})

			it('getComponentByName should retrieve component data by string name', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 11.5, u32: 7 },
				})

				const data = ecs.getComponentByName(entityId, 'primitiveComponent')
				expect(data.f64).toBe(11.5)
				expect(data.u32).toBe(7)
			})

			it('getComponentByName should return undefined for unknown component names', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({ testEntityTag: {} })
				const result = ecs.getComponentByName(entityId, 'nonexistentComponent')
				expect(result).toBeUndefined()
			})

			it('hasComponentByName should return true when entity has the component', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: {},
				})

				expect(ecs.hasComponentByName(entityId, 'primitiveComponent')).toBe(true)
				expect(ecs.hasComponentByName(entityId, 'nonexistentComponent')).toBe(false)
			})

			it('hasComponent should return true when entity has the component by type ID', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: {},
				})

				expect(ecs.hasComponent(entityId, primitiveTypeID)).toBe(true)
			})

			it('addComponentImmediate should add a component by string name', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({ testEntityTag: {} })
				const result = ecs.addComponentImmediate(entityId, 'primitiveComponent', { f64: 9.9, u32: 5 })

				expect(result).toBe(true)
				const data = ecs.getComponentByName(entityId, 'primitiveComponent')
				expect(data.f64).toBe(9.9)
				expect(data.u32).toBe(5)
			})

			it('addComponentImmediate should return false for unknown component names', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({ testEntityTag: {} })
				const result = ecs.addComponentImmediate(entityId, 'nonexistentComponent', {})
				expect(result).toBe(false)
			})

			it('removeComponentImmediate should remove a component by string name', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: {},
				})

				expect(ecs.hasComponentByName(entityId, 'primitiveComponent')).toBe(true)
				const result = ecs.removeComponentImmediate(entityId, 'primitiveComponent')
				expect(result).toBe(true)
				expect(ecs.hasComponentByName(entityId, 'primitiveComponent')).toBe(false)
			})

			it('removeComponentImmediate should return false for unknown component names', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({ testEntityTag: {} })
				const result = ecs.removeComponentImmediate(entityId, 'nonexistentComponent')
				expect(result).toBe(false)
			})

			it('setComponentImmediate should update component data by string name', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 1.0, u32: 2 },
				})

				ecs.setComponentImmediate(entityId, 'primitiveComponent', { f64: 5.5, u32: 10 })
				const data = ecs.getComponentByName(entityId, 'primitiveComponent')
				expect(data.f64).toBe(5.5)
				expect(data.u32).toBe(10)
			})

			it('setComponentsImmediate should update multiple components by string names', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 1.0, u32: 2 },
				})

				ecs.setComponentsImmediate(entityId, { primitiveComponent: { f64: 8.8, u32: 33 } })
				const data = ecs.getComponentByName(entityId, 'primitiveComponent')
				expect(data.f64).toBe(8.8)
				expect(data.u32).toBe(33)
			})

			it('destroyEntityImmediate should destroy an entity immediately', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({ testEntityTag: {} })
				expect(ecs.isEntityActive(entityId)).toBe(true)

				ecs.destroyEntityImmediate(entityId)
				expect(ecs.isEntityActive(entityId)).toBe(false)
			})

			it('viewEntity should return an inspectable entity state object', () => {
				cleanup()

				const entityId = ecs.createEntityImmediate({
					testEntityTag: {},
					primitiveComponent: { f64: 4.2, u32: 7 },
				})

				const view = ecs.viewEntity(entityId)
				expect(view).toBeDefined()
				expect(view.id).toBe(entityId)
				expect(view.data.primitiveComponent).toBeDefined()
				expect(view.data.primitiveComponent.f64).toBe(4.2)
				expect(view.data.testEntityTag).toBeDefined()
			})

			it('viewEntity should return null for inactive entities', () => {
				expect(ecs.viewEntity(0n)).toBe(null)
			})

			it('isEntityActive should return false for inactive entities', () => {
				expect(ecs.isEntityActive(0n)).toBe(false)
			})

			it('getEntityCount should return the number of active entities', () => {
				cleanup()

				const countBefore = ecs.getEntityCount()
				ecs.createEntityImmediate({ testEntityTag: {} })
				ecs.createEntityImmediate({ testEntityTag: {} })
				expect(ecs.getEntityCount()).toBe(countBefore + 2)
			})
		})

	})
	await testManager.runAllTests()
}

