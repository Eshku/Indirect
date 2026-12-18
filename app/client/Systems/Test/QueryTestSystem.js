const ecs = await import('@core/ecs.js')

const { engine } = await import(`@client/Engine.js`)
const { testManager } = engine.getManagers()

const { describe, it, expect } = await import(`@managers/TestManager/TestAPI.js`)

const { queryTestTag, queryTestToggle, componentA, componentB } = ecs.getComponentIDs()

/**
 * A test system dedicated to testing the core functionality and reactivity of the Query system.
 * It verifies that queries correctly track entities as components are added, removed, and as entities are destroyed.
 */

ecs.registerTask({
	name: 'QueryTest',
	frequency: 'init',
	type: 'main_thread',
	function: runQueryTests,
})

async function runQueryTests() {
	// Pre-compile payloads to make tests cleaner and more efficient.
	const togglePayload = ecs.compile({ queryTestToggle: {} })

	// A helper to clean up all test entities between tests to ensure isolation.
	const cleanup = () => {
		// This query will find all entities created by this test system.
		const query = ecs.getQuery({ with: [queryTestTag] })
		const chunkIds = query.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			// Use the highly efficient chunk-based destruction command.
			ecs.destroyEntitiesInChunk(chunkIds[i])
		}
		ecs.flush()
	}

	describe('Query System', () => {
		describe('Basic `with` and `without` queries', () => {
			it('should correctly count entities based on component presence', () => {
				cleanup()

				// Create one entity with the toggle, one without. Use ComponentA/B as markers.
				ecs.createEntity(ecs.compile({ queryTestTag: {}, componentA: {} }), 1)
				ecs.createEntity(ecs.compile({ queryTestTag: {}, queryTestToggle: {}, componentB: {} }), 1)
				ecs.flush()

				const withQuery = ecs.getQuery({ with: [queryTestTag, queryTestToggle] })
				const withoutQuery = ecs.getQuery({ with: [queryTestTag], without: [queryTestToggle] })

				expect(withQuery.count).toBe(1)
				expect(withoutQuery.count).toBe(1)

				const entityWithToggle = withQuery.getSingleEntity()
				const entityWithoutToggle = withoutQuery.getSingleEntity()

				expect(entityWithToggle).toBeDefined()
				expect(entityWithoutToggle).toBeDefined()

				// Verify we got the right entities by checking for the marker components.
				expect(ecs.hasComponentByName(entityWithToggle, 'ComponentB')).toBe(true)
				expect(ecs.hasComponentByName(entityWithoutToggle, 'ComponentA')).toBe(true)
			})
		})

		describe('Query reactivity to structural changes', () => {
			it('should update when a component is added', () => {
				cleanup()
				const withQuery = ecs.getQuery({ with: [queryTestTag, queryTestToggle] })
				const withoutQuery = ecs.getQuery({ with: [queryTestTag], without: [queryTestToggle] })

				const placeholder_e1 = ecs.createEntity(ecs.compile({ queryTestTag: {} }), 1)
				ecs.flush()

				// Before change
				expect(withQuery.count).toBe(0)
				expect(withoutQuery.count).toBe(1)
				const real_e1 = withoutQuery.getSingleEntity()
				expect(real_e1).toBeDefined()

				// Add component using the real entity ID. Placeholders are only valid
				// for the duration of a single command buffer flush.
				const location = {}
				ecs.getEntityLocation(real_e1, location)
				ecs.addComponent(real_e1, togglePayload)
				ecs.flush()

				// After change
				expect(withQuery.count).toBe(1)
				expect(withoutQuery.count).toBe(0)
				expect(withQuery.getSingleEntity()).toBe(real_e1)
			})

			it('should update when a component is removed', () => {
				cleanup()
				const withQuery = ecs.getQuery({ with: [queryTestTag, queryTestToggle] })
				const withoutQuery = ecs.getQuery({ with: [queryTestTag], without: [queryTestToggle] })

				ecs.createEntity(ecs.compile({ queryTestTag: {}, queryTestToggle: {} }), 1)
				ecs.flush()

				// Before change
				expect(withQuery.count).toBe(1)
				expect(withoutQuery.count).toBe(0)
				const real_e1 = withQuery.getSingleEntity()
				expect(real_e1).toBeDefined()

				// Remove component
				ecs.removeComponent(real_e1, queryTestToggle)
				ecs.flush()

				// After change
				expect(withQuery.count).toBe(0)
				expect(withoutQuery.count).toBe(1)
				expect(withoutQuery.getSingleEntity()).toBe(real_e1)
			})

			it('should update when an entity is destroyed', () => {
				cleanup()
				const withQuery = ecs.getQuery({ with: [queryTestTag, queryTestToggle] })

				ecs.createEntity(ecs.compile({ queryTestTag: {}, queryTestToggle: {} }), 1)
				ecs.flush()

				const real_e1 = withQuery.getSingleEntity()
				expect(withQuery.count).toBe(1)

				ecs.destroyEntity(real_e1)
				ecs.flush()

				expect(withQuery.count).toBe(0)
			})
		})

		describe('`any` query', () => {
			it('should find entities with any of the specified components', () => {
				cleanup()
				const anyQuery = ecs.getQuery({ with: [queryTestTag], any: [componentA, componentB] })

				// Create entities with different combinations
				ecs.createEntity(ecs.compile({ queryTestTag: {}, componentA: {} }), 1)
				ecs.createEntity(ecs.compile({ queryTestTag: {}, componentB: {} }), 1)
				ecs.createEntity(ecs.compile({ queryTestTag: {} }), 1) // This one should not match
				ecs.flush()

				expect(anyQuery.count).toBe(2)
			})
		})

		describe('Query Caching', () => {
			it('should return the same query instance for the same definition', () => {
				const options = { with: [queryTestTag, queryTestToggle], without: [componentA] }
				const q1 = ecs.getQuery(options)
				const q2 = ecs.getQuery(options)
				expect(q1).toBe(q2)
			})

			it('should return different query instances for different definitions', () => {
				const q1 = ecs.getQuery({ with: [componentA] })
				const q2 = ecs.getQuery({ with: [componentB] })
				const q3 = ecs.getQuery({ with: [componentA], without: [componentB] })
				expect(q1).not.toBe(q2)
				expect(q1).not.toBe(q3)
				expect(q2).not.toBe(q3)
			})
		})
	})

	await testManager.runAllTests()
}

