const { engine } = await import(`@client/Engine.js`)

const { ecs } = engine.getManagers()

import {
	getQuery,
	compile,
	instantiate,
	getChunkSize,
	getEntities,
	addComponent,
	addComponentsToEntities,
	removeComponent,
	removeComponentsFromEntities,
	setComponent,
	setComponentSilent,
	destroyEntity,
	destroyEntitiesInChunk,
} from '@core/systemAPI.js'

const benchmarkConfig = {
	// Options: 'creation', 'creation_identical', 'creation_varied',
	// 'destruction', 'destruction_bulk',
	// 'structuralChange', 'structuralChangeBulk',
	// 'setData', 'setDataSilent'
	activeBenchmark: 'creation',

	creation: {
		entityCount: 0,
		batchSize: 6_000, // 6k
	},
	creation_identical: {
		entityCount: 0,
		batchSize: 50_000, //50 before, destruction spikes expected.
	},
	creation_varied: {
		entityCount: 0,
		batchSize: 35_000, // 35k
	},
	destruction: {
		entityCount: 400_000,
		batchSize: 6_000, //6k
	},
	destruction_bulk: {
		entityCount: 1_500_000,
		batchSize: 5, // basically free, until re-creation kicks in
	},
	structuralChange: {
		entityCount: 50_000,
		batchSize: 6_000, //6k
	},
	structuralChangeBulk: {
		entityCount: 50_000,
		batchSize: 7_000, //7k+
	},
	setData: {
		entityCount: 100_000,
		batchSize: 15_000, //6k
	},
	setDataSilent: {
		entityCount: 100_000,
		batchSize: 16_000, // slightly faster then non-silent.
	},
}

const { position, velocity, componentA, componentB, commandBufferBenchmarkTag } = ecs.getComponentIDs()

const benchmarkQuery = getQuery({ with: [commandBufferBenchmarkTag] })
const addQuery = getQuery({ with: [commandBufferBenchmarkTag, componentA], without: [componentB] })
const removeQuery = getQuery({ with: [commandBufferBenchmarkTag, componentA, componentB] })
let creationPayload = null
let addComponentPayload = null
let setComponentPayload = null
let setComponentMutators = null
let silentSetComponentPayload = null
let silentSetComponentMutators = null
let varyingCreationPayload = null
let isAdding = true // For structural change benchmark

ecs.registerTask({
	name: 'EntityCommandBufferBenchmark Init',
	frequency: 'init',
	type: 'main_thread',
	function: initEntityCommandBufferBenchmark,
})

ecs.registerTask({
	name: 'EntityCommandBufferBenchmark',
	frequency: 'pre-render',
	type: 'main_thread',
	reads: [commandBufferBenchmarkTag, componentA, componentB, position],
	function: runEntityCommandBufferBenchmark,
})

function initEntityCommandBufferBenchmark() {
	// --- Payloads ---
	// This payload is used for initial population of most benchmarks, which can be very large.
	// We must compile it with a capacity large enough for the biggest benchmark's entityCount.
	const maxEntityCount = Math.max(
		benchmarkConfig.destruction.entityCount,
		benchmarkConfig.destruction_bulk.entityCount,
		benchmarkConfig.structuralChange.entityCount,
		benchmarkConfig.structuralChangeBulk.entityCount,
		benchmarkConfig.setData.entityCount,
		benchmarkConfig.setDataSilent.entityCount,
	)
	creationPayload = compile(
		{
			commandBufferBenchmarkTag: {},
			componentA: {},
			position: { x: 1, y: 2 },
			velocity: { x: 3, y: 4 },
		},
		{ count: maxEntityCount },
	)

	addComponentPayload = compile({ componentB: {} }, { count: benchmarkConfig.structuralChange.batchSize })

	// 'set' payload is also pre-compiled. We will use its mutators in the loop.
	setComponentPayload = compile({ position: { x: 99, y: 99 } }, { count: benchmarkConfig.setData.batchSize })
	setComponentMutators = setComponentPayload.buffers

	// 'set' silent payload is also pre-compiled. We will use its mutators in the loop.
	silentSetComponentPayload = compile(
		{ position: { x: 100, y: 100 } },
		{ count: benchmarkConfig.setDataSilent.batchSize },
	)
	silentSetComponentMutators = silentSetComponentPayload.buffers

	// --- Varied Creation Payload (new API) ---
	const variedConfig = benchmarkConfig.creation_varied
	varyingCreationPayload = compile(
		{
			commandBufferBenchmarkTag: {},
			componentA: {},
			position: {}, // We will vary this one
			velocity: { x: 3, y: 4 },
		},
		{ count: variedConfig.batchSize },
	)

	// --- State ---
	isAdding = true // For structural change benchmark

	if (
		benchmarkConfig.activeBenchmark !== 'creation' &&
		benchmarkConfig.activeBenchmark !== 'creation_identical' &&
		benchmarkConfig.activeBenchmark !== 'creation_varied'
	) {
		const config = benchmarkConfig[benchmarkConfig.activeBenchmark]
		instantiate(creationPayload, config.entityCount)
	}
}

function runEntityCommandBufferBenchmark({ deltaTime }) {
	switch (benchmarkConfig.activeBenchmark) {
		case 'creation':
			_runCreation()
			break
		case 'creation_identical':
			_runCreationIdentical()
			break
		case 'creation_varied':
			_runCreationVaried()
			break
		case 'destruction':
			_runDestruction()
			break
		case 'destruction_bulk':
			_runDestructionBulk()
			break
		case 'structuralChange':
			_runStructuralChange()
			break
		case 'structuralChangeBulk':
			_runStructuralChangeBulk()
			break
		case 'setData':
			_runSetData()
			break
		case 'setDataSilent':
			_runSetDataSilent()
			break
	}
}

function _runCreation() {
	const config = benchmarkConfig.creation
	// Destroy all entities from the previous frame and create a new batch.
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		if (getChunkSize(chunkId) > 0) destroyEntitiesInChunk(chunkId)
	}
	for (let i = 0; i < config.batchSize; i++) {
		instantiate(creationPayload)
	}
}

function _runCreationIdentical() {
	const config = benchmarkConfig.creation_identical
	// Destroy all entities from the previous frame and create a new batch.
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		if (getChunkSize(chunkId) > 0) destroyEntitiesInChunk(chunkId)
	}
	instantiate(creationPayload, config.batchSize)
}

function _runCreationVaried() {
	const config = benchmarkConfig.creation_varied
	// Destroy all entities from the previous frame and create a new batch.
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		if (getChunkSize(chunkId) > 0) destroyEntitiesInChunk(chunkId)
	}
	// New implementation: mutate the pre-compiled payload's buffers before instantiating.
	for (let i = 0; i < config.batchSize; i++) {
		varyingCreationPayload.buffers.position.x[i] = Math.random() * 100
		varyingCreationPayload.buffers.position.y[i] = Math.random() * 100
	}
	instantiate(varyingCreationPayload, config.batchSize)
}

function _runDestruction() {
	const config = benchmarkConfig.destruction
	// Create entities to replace the ones destroyed in the previous frame.
	instantiate(creationPayload, config.batchSize)

	let destroyedCount = 0
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const entities = getEntities(chunkId)
		for (let j = 0; j < getChunkSize(chunkId); j++) {
			if (destroyedCount >= config.batchSize) break
			destroyEntity(entities[j])
			destroyedCount++
		}
		if (destroyedCount >= config.batchSize) break
	}
}

function _runDestructionBulk() {
	const config = benchmarkConfig.destruction_bulk
	// Ensure we have enough entities to destroy.
	const currentCount = benchmarkQuery.count
	if (currentCount < config.entityCount / 2) {
		instantiate(creationPayload, config.entityCount - currentCount)
	}

	// Destroy a number of full chunks per frame as defined by batchSize.
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < config.batchSize; i++) {
		if (i >= chunkIds.length) break // Stop if we run out of chunks to destroy.
		const chunkToDestroy = chunkIds[i]
		if (getChunkSize(chunkToDestroy) > 0) destroyEntitiesInChunk(chunkToDestroy)
	}
}

function _runStructuralChange() {
	const config = benchmarkConfig.structuralChange
	if (isAdding) {
		let processedCount = 0
		const chunkIds = addQuery.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const entities = getEntities(chunkId)
			for (let j = 0; j < getChunkSize(chunkId); j++) {
				if (processedCount >= config.batchSize) break
				addComponent(entities[j], addComponentPayload)
				processedCount++
			}
			if (processedCount >= config.batchSize) break
		}
		// If we processed fewer than the batch size, it means we're done adding.
		if (processedCount < config.batchSize) {
			isAdding = false
		}
	} else {
		let processedCount = 0
		const chunkIds = removeQuery.getChunks()
		for (let i = 0; i < chunkIds.length; i++) {
			const chunkId = chunkIds[i]
			const entities = getEntities(chunkId)
			for (let j = 0; j < getChunkSize(chunkId); j++) {
				if (processedCount >= config.batchSize) break
				removeComponent(entities[j], componentB)
				processedCount++
			}
			if (processedCount >= config.batchSize) break
		}
		// If we processed fewer than the batch size, it means we're done removing.
		if (processedCount < config.batchSize) {
			isAdding = true
		}
	}
}

function _runStructuralChangeBulk() {
	const config = benchmarkConfig.structuralChangeBulk

	if (isAdding) {
		const entities = Array.from(
			addQuery.getChunks().flatMap(chunkId => Array.from(getEntities(chunkId).slice(0, getChunkSize(chunkId)))),
		).slice(0, config.batchSize)

		if (entities.length > 0) {
			addComponentsToEntities(entities, addComponentPayload)
		}

		if (entities.length < config.batchSize) {
			isAdding = false
		}
	} else {
		const entities = Array.from(
			removeQuery.getChunks().flatMap(chunkId => Array.from(getEntities(chunkId).slice(0, getChunkSize(chunkId)))),
		).slice(0, config.batchSize)

		if (entities.length > 0) {
			removeComponentsFromEntities(entities, [componentB])
		}

		if (entities.length < config.batchSize) {
			isAdding = true
		}
	}
}

function _runSetData() {
	const config = benchmarkConfig.setData
	// Mutate the payload's data directly before issuing commands.
	// This simulates a real-world scenario where data changes each frame.
	setComponentMutators.position.x[0] = Math.random() * 100
	setComponentMutators.position.y[0] = Math.random() * 100

	let processedCount = 0
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const entities = getEntities(chunkId)
		for (let j = 0; j < getChunkSize(chunkId); j++) {
			if (processedCount >= config.batchSize) break
			setComponent(entities[j], setComponentPayload)
			processedCount++
		}
		if (processedCount >= config.batchSize) break
	}
}

function _runSetDataSilent() {
	const config = benchmarkConfig.setDataSilent
	// Mutate the payload's data directly before issuing commands.
	// This simulates a real-world scenario where data changes each frame.
	silentSetComponentMutators.position.x[0] = Math.random() * 100
	silentSetComponentMutators.position.y[0] = Math.random() * 100

	let processedCount = 0
	const chunkIds = benchmarkQuery.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const entities = getEntities(chunkId)
		for (let j = 0; j < getChunkSize(chunkId); j++) {
			if (processedCount >= config.batchSize) break
			setComponentSilent(entities[j], silentSetComponentPayload)
			processedCount++
		}
		if (processedCount >= config.batchSize) break
	}
}
