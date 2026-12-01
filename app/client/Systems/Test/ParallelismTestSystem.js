const { engine } = await import(`@client/Engine.js`)
const { ecs, layerManager } = engine.getManagers()

// Module-scope access to the system helper APIs. In the task architecture there is
// no `this` (no class instance), so we import the helpers we need directly from the
// system API facade. These wrap the command buffer, query manager, and entity store.
import {
	compile,
	instantiate,
	getQuery,
	getComponentData,
	getChunkSize,
	getEntities,
	destroyEntitiesInChunk,
} from '@core/systemAPI.js'

const { position, velocity, column, parallelismTestTag } = ecs.getComponentIDs()
const { parallelismTest } = ecs.getKernelIDs()

const WORLD_WIDTH = 800
const LEFT_BOUNDARY = WORLD_WIDTH * 0.1
const RIGHT_BOUNDARY = WORLD_WIDTH * 0.9

/**
 *
 * A "system" file is now just a container for one or more registered tasks. This file
 * exercises all task types together:
 *
 * - INIT_TASK      (frequency 'init',    type 'main_thread')        — one-time PIXI + entity setup.
 * - KERNEL_TASK    (frequency 'logic',   type 'kernel')      — parallel per-chunk movement.
 * - PARTITION_TASK (frequency 'logic',   type 'partitioner') — emits the kernel jobs.
 * - PROCESS_TASK   (frequency 'logic',   type 'main_thread')        — sprite sync + verification.
 *
 * Ordering is data-driven: the kernel `writes: [position]` and the process task
 * `reads: [position, column]`, so the resolver inserts a RAW edge kernel -> process,
 * guaranteeing PROCESS runs only after ALL parallel kernel jobs for the frame complete.
 * This replaces the old class model's implicit "kernels run before process" rule.
 *
 * Queries are created at MODULE scope. This is safe: queries self-prime (they pick up
 * every existing archetype on creation, and receive archetype/chunk events as entities
 * spawn later — e.g. the entities created by INIT_TASK after the command-buffer flush).
 * See Migration Note A in the plan doc.
 */

let particleContainer = null
let textContainer = null
let labelBackgrounds = null
let particleTexture = null

const entitySprites = new Map()
const debugLabels = new Map()
let spritesInitialized = false

let query = null
let creationPayload = null
let creationMutators = null

const worldHeight = 1000
const topMargin = 50
const totalChunksToCreate = 30
const chunksPerColumn = 10

// --- One-time startup setup (runs once, pre-loop, through the resolver) ---
const INIT_TASK = ecs.registerTask({
	name: 'ParallelismTest Init',
	frequency: 'init',
	type: 'main_thread',
	function: initTask,
})

// --- Partitioner: emits one kernel job per matching chunk each logic tick ---
// Partitioner registered before kernel to mirror execution order.
const PARTITION_TASK = ecs.registerTask({
	name: 'ParallelismTest Partition',
	frequency: 'logic',
	type: 'partitioner',
	reads: [parallelismTestTag],
	function: partitionTask,
})

// --- Parallel kernel: moves entities horizontally, bounces off screen edges ---
const KERNEL_TASK = ecs.registerTask({
	name: 'ParallelismTest Move Kernel',
	frequency: 'logic',
	type: 'kernel',
	kernel: parallelismTest,
	reads: [velocity],
	writes: [position],
	context: {
		position,
		velocity,
		rightBoundary: RIGHT_BOUNDARY,
		leftBoundary: LEFT_BOUNDARY,
	},
})

// --- Main-thread work: syncs sprites + verifies column consistency ---
// reads [position, column] -> resolver orders it AFTER the kernel (RAW on position).
const PROCESS_TASK = ecs.registerTask({
	name: 'ParallelismTest Sync',
	frequency: 'logic',
	type: 'main_thread',
	function: processTask,
	reads: [position, column],
})

function initTask() {
	// --- PIXI Setup ---
	particleContainer = new PIXI.Container()
	textContainer = new PIXI.Container()
	labelBackgrounds = new PIXI.Graphics()

	layerManager.getLayer('gameContainer').addChild(particleContainer)
	layerManager.getLayer('gameContainer').addChild(labelBackgrounds)
	layerManager.getLayer('gameContainer').addChild(textContainer)

	// Create a reusable 4x4 white texture for the sprites.
	// This is much more performant than drawing graphics every frame.
	const canvas = document.createElement('canvas')
	canvas.width = 4
	canvas.height = 4
	const ctx = canvas.getContext('2d')
	ctx.fillStyle = 'white'
	ctx.fillRect(0, 0, 4, 4)
	particleTexture = PIXI.Texture.from(canvas)

	// --- Query (module scope) ---
	query = getQuery({
		with: [position, velocity, parallelismTestTag, column],
	})

	creationPayload = compile({
		position: { x: 0, y: 0 },
		velocity: { x: 1, y: 0 },
		parallelismTestTag: {}, // Tag for this system's entities
		column: { index: 0 }, // Component to identify which column an entity belongs to
	})
	creationMutators = creationPayload.buffers

	// --- Visual Test Setup: Create a Grid of Entities ---
	// We will create long, continuous vertical columns of entities. Each column spans
	// multiple chunks. This makes it easy to visually detect if chunks are processed
	// out of sync, as it would create a horizontal "tear" in a column.

	// 1. Calculate how many entities of our test archetype fit into one chunk.
	// We use the same logic as the EntityManager to get a precise count.
	const TARGET_CHUNK_SIZE_BYTES = 16384 // 16KB
	const MIN_CHUNK_CAPACITY = 16
	const archetypeId = creationPayload.archetypeId
	const bytesPerEntity = ecs.entityManager.getBytesPerEntityInArchetype(archetypeId)
	const entitiesPerChunk = Math.max(
		MIN_CHUNK_CAPACITY,
		bytesPerEntity > 0 ? Math.floor(TARGET_CHUNK_SIZE_BYTES / bytesPerEntity) : MIN_CHUNK_CAPACITY,
	)

	// For reference, the byte size is calculated as:
	// Entity ID (8) + Position (16) + Velocity (16) + ParallelismTestTag (0) + Column (1) = 41 bytes per entity.
	// entitiesPerChunk = floor(16384 / 41) = 399.
	// console.log(`[ParallelismTest] Bytes per entity: ${bytesPerEntity}, Entities per chunk: ${entitiesPerChunk}`)

	// 2. Derive column count and total entities from chunk configuration.
	const columnCount = Math.floor(totalChunksToCreate / chunksPerColumn)
	if (columnCount === 0) {
		console.warn('[ParallelismTest] totalChunksToCreate is less than chunksPerColumn. No columns will be created.')
		return
	}
	const columnSpacing = (RIGHT_BOUNDARY - LEFT_BOUNDARY) / (columnCount > 1 ? columnCount - 1 : 1)
	const entitiesPerColumn = chunksPerColumn * entitiesPerChunk
	const totalEntitiesToCreate = columnCount * entitiesPerColumn

	// 3. Create the entities column by column.
	for (let i = 0; i < totalEntitiesToCreate; i++) {
		const columnIndex = Math.floor(i / entitiesPerColumn)
		const entityIndexInColumn = i % entitiesPerColumn

		// Position entities to form vertical columns.
		creationMutators.position.x[0] = LEFT_BOUNDARY + columnIndex * columnSpacing
		creationMutators.position.y[0] = topMargin + (entityIndexInColumn / entitiesPerColumn) * (worldHeight - topMargin)
		creationMutators.column.index[0] = columnIndex

		instantiate(creationPayload)
	}
}

function _initializeSprites() {
	// Runs once on the first process tick, after entities exist. Populates the sprite
	// map so the per-frame loop stays a simple hot loop.
	const chunkIds = query.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const entities = getEntities(chunkId)
		for (let j = 0; j < getChunkSize(chunkId); j++) {
			const entityId = entities[j]
			const sprite = new PIXI.Sprite(particleTexture)
			sprite.anchor.set(0.5)
			entitySprites.set(entityId, sprite)
			particleContainer.addChild(sprite)
		}
	}

	// Check if we actually found and initialized any sprites.
	if (entitySprites.size > 0) {
		spritesInitialized = true
		console.log(`[ParallelismTest] Initialized ${entitySprites.size} sprites.`)
	}
}

/**
 * Partitioner task: emits one parallel kernel job per matching chunk.
 * Zero-allocation — writes directly into the Scheduler's jobsSAB via the TaskWriter.
 * @param {import('../../Managers/SystemManager/TaskWriter.js').TaskWriter} writer
 * @param {object} frameContext
 */
function partitionTask(writer, frameContext) {
	writer.scheduleQuery(query, KERNEL_TASK)
}

function processTask(frameContext) {
	const { currentVersion } = frameContext

	// --- 1. Initialize Sprites (if needed) ---
	if (!spritesInitialized) {
		_initializeSprites()
		if (!spritesInitialized) return
	}

	// --- 2. Render Particles and Debug Labels ---
	labelBackgrounds?.clear?.()
	const columnInfo = new Map() // Map<columnIndex, {x, chunkIds: Set}>

	// Update sprite positions and gather debug info in a single, streamlined loop.
	const chunkIds = query.getChunks()
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const entities = getEntities(chunkId)
		const positions = getComponentData(chunkId, position)
		const columns = getComponentData(chunkId, column)

		for (let j = 0; j < getChunkSize(chunkId); j++) {
			const entityId = entities[j]
			const x = positions.x[j]
			const y = positions.y[j]

			const sprite = entitySprites.get(entityId)
			sprite.position.set(x, y)

			const columnIndex = columns.index[j]
			if (!columnInfo.has(columnIndex)) {
				columnInfo.set(columnIndex, { x: 0, chunkIds: new Set() })
			}
			const info = columnInfo.get(columnIndex)
			info.x = x
			info.chunkIds.add(chunkId)
		}
	}

	// Draw the text labels above each column.
	labelBackgrounds.fill({ color: 0x000000, alpha: 0.5 })
	for (const [columnIndex, info] of columnInfo.entries()) {
		const chunkText = `${[...info.chunkIds].join(',')}`
		let textObject = debugLabels.get(columnIndex)

		if (!textObject) {
			textObject = new PIXI.Text({
				text: '',
				style: { fontFamily: 'Arial', fontSize: 10, fill: 0x00ff00 },
			})
			debugLabels.set(columnIndex, textObject)
			textContainer.addChild(textObject)
		}
		textObject.text = chunkText
		textObject.x = info.x - 20
		textObject.y = 15

		const textBounds = textObject.getBounds()
		labelBackgrounds.rect(textBounds.x - 4, textBounds.y - 2, textBounds.width + 8, textBounds.height + 4)
	}

	// --- 3. Verification Step ---
	// Runs after all parallel kernel jobs (guaranteed by the resolver's RAW edge).
	if (currentVersion % 60 !== 0) return

	const columns = new Map()

	// Group all entities by their column index.
	for (let i = 0; i < chunkIds.length; i++) {
		const chunkId = chunkIds[i]
		const positions = getComponentData(chunkId, position)
		const columnIndices = getComponentData(chunkId, column)

		for (let j = 0; j < getChunkSize(chunkId); j++) {
			const columnIndex = columnIndices.index[j]
			const x = positions.x[j]

			if (!columns.has(columnIndex)) {
				columns.set(columnIndex, [])
			}
			columns.get(columnIndex).push(x)
		}
	}

	// Verify that all entities within each column have the same X position.
	for (const [columnIndex, xPositions] of columns.entries()) {
		const firstX = xPositions[0]
		if (!xPositions.every(x => x === firstX)) {
			console.warn(`[ParallelismTest] Inconsistency detected in column ${columnIndex}! X positions:`, xPositions)
		}
	}
}
