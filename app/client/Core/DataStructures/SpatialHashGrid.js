// These can be tuned based on game needs.
export const SPATIAL_GRID_CONFIG = {
	GRID_WIDTH: 256, // In cells
	GRID_HEIGHT: 256, // In cells
	CELL_SIZE: 32, // In world units (e.g., pixels)
	MAX_NODES: 65536 * 2, // Max entities that can be in the grid at once (including duplicates for large entities)
	// Hysteresis: How far (in cells) the player can move from the center before the grid "snaps"
	SAFE_ZONE_OFFSET: 64,
}

// --- Node Layout (16 bytes per node) ---
// Each node stores a pointer to an entity and a pointer to the next node in the cell's linked list.
// To allow for fast, direct access to component data without expensive lookups, we store not just the
// entity ID, but also its location (chunkId and index within the chunk).
// - Bytes 0-7:   `entityId` (BigUint64)
// - Bytes 8-11:  `nextIndex` (Int32)
// - Bytes 12-13: `chunkId` (Uint16)
// - Bytes 14-15: `entityIndex` (Uint16)
export const NODE_BYTE_STRIDE = 16
export const NODE_STRIDE_U64 = 2 // 16 / 8
export const NODE_STRIDE_I32 = 4 // 16 / 4
export const NODE_STRIDE_U16 = 8 // 16 / 2

/**
 * A thread-safe, sliding spatial hash grid built on SharedArrayBuffers.
 * This class provides an API to interact with the shared data structures, but does not hold state itself.
 * It's designed to be instantiated on both the main thread and worker threads.
 */
// --- Cached instance per isolate ---
// Each thread (main or worker) has its own module scope, so this is naturally
// per-thread. Workers can use this just as well as the main thread — each gets
// its own isolated instance over the same shared buffers.
export class SpatialHashGrid {
	static #instance = null

	/**
	 * Returns a cached SpatialHashGrid instance, creating it on first call.
	 * Each isolate (main thread or worker) gets its own cached instance over
	 * the same underlying SharedArrayBuffers.
	 * @param {object} sabs - The shared buffers from physicsManager.getSpatialHashGridSABs()
	 * @returns {SpatialHashGrid}
	 */
	static getSpatialHashGrid(sabs) {
		if (!SpatialHashGrid.#instance) {
			SpatialHashGrid.#instance = new SpatialHashGrid(sabs)
		}
		return SpatialHashGrid.#instance
	}

	/**
	 * Resets the cached instance (useful for testing / HMR).
	 */
	static resetSpatialHashGrid() {
		SpatialHashGrid.#instance = null
	}

	/**
	 * @param {object} sharedBuffers - The object containing the SABs from initSABs.
	 */
	constructor({ gridCellsSAB, gridOriginSAB, nodesSAB, allocatorSAB, config }) {
		this.config = config

		// --- Create TypedArray views over the shared buffers ---
		this.gridCellsView = new Int32Array(gridCellsSAB)
		this.gridOriginView = new Float64Array(gridOriginSAB)
		this.allocatorView = new Uint32Array(allocatorSAB)
		this.nodeEntityIdView = new BigUint64Array(nodesSAB)
		this.nodeNextIndexView = new Int32Array(nodesSAB)
		this.nodeDataView = new Uint16Array(nodesSAB) // For chunkId and entityIndex

		// --- Pre-calculate constants for convenience ---
		this.gridWidth = this.config.GRID_WIDTH
		this.gridHeight = this.config.GRID_HEIGHT
		this.cellSize = this.config.CELL_SIZE
		this.maxNodes = this.config.MAX_NODES
		this.invCellSize = 1 / this.config.CELL_SIZE
		this.safeZoneOffset = this.config.SAFE_ZONE_OFFSET
	}

	/**
	 * Clears the grid and repositions it based on the player's position using hysteresis.
	 * This should be called once per frame on the main thread before populating.
	 * @param {number} playerX - The player's world X coordinate.
	 * @param {number} playerY - The player's world Y coordinate.
	 */
	clearAndReposition(playerX, playerY) {
		const [originX, originY] = this.gridOriginView
		const gridHalfWidth = (this.gridWidth / 2) * this.cellSize
		const gridHalfHeight = (this.gridHeight / 2) * this.cellSize
		const safeZoneHalfSize = this.safeZoneOffset * this.cellSize

		// Calculate the current safe zone boundaries
		const safeZoneCenterX = originX + gridHalfWidth
		const safeZoneCenterY = originY + gridHalfHeight
		const safeMinX = safeZoneCenterX - safeZoneHalfSize
		const safeMaxX = safeZoneCenterX + safeZoneHalfSize
		const safeMinY = safeZoneCenterY - safeZoneHalfSize
		const safeMaxY = safeZoneCenterY + safeZoneHalfSize

		// Check if the player has moved outside the safe zone
		if (playerX < safeMinX || playerX > safeMaxX || playerY < safeMinY || playerY > safeMaxY) {
			// Snap the grid to re-center on the player's new position
			this.gridOriginView[0] = playerX - gridHalfWidth
			this.gridOriginView[1] = playerY - gridHalfHeight
		}

		// Reset the grid for the new frame
		this.gridCellsView.fill(-1)
		this.allocatorView[0] = 0
	}

	/**
	 * Populates the grid with an entity.
	 * @param {bigint} entityId - The unique ID of the entity.
	 * @param {number} chunkId - The ID of the chunk the entity resides in.
	 * @param {number} entityIndex - The index of the entity within its chunk.
	 * @param {number} minX - The minimum world X coordinate of the entity's AABB.
	 * @param {number} minY - The minimum world Y coordinate of the entity's AABB.
	 * @param {number} maxX - The maximum world X coordinate of the entity's AABB.
	 * @param {number} maxY - The maximum world Y coordinate of the entity's AABB.
	 * @returns {boolean} - True if the entity was added, false if it was out of bounds or the grid was full.
	 */
	add(entityId, chunkId, entityIndex, minX, minY, maxX, maxY) {
		const [originX, originY] = this.gridOriginView
		const gridWorldWidth = this.gridWidth * this.cellSize
		const gridWorldHeight = this.gridHeight * this.cellSize

		// Broad-phase culling: if the entity is entirely outside the grid's world bounds, do nothing.
		// This prevents entities far away from being incorrectly added to the grid's edge cells.
		if (maxX < originX || minX > originX + gridWorldWidth || maxY < originY || minY > originY + gridWorldHeight) {
			return false // Not added, but not an error. It's just culled.
		}

		// Convert world coordinates to grid cell coordinates
		const startX = Math.floor((minX - originX) * this.invCellSize)
		const startY = Math.floor((minY - originY) * this.invCellSize)
		// The AABB is treated as a half-open interval [min, max). To handle cases where the
		// max coordinate falls exactly on a cell boundary, we subtract a small epsilon.
		// This ensures that an entity with AABB [0, 32) is correctly placed only in cell 0, not cell 1.
		const endX = Math.floor((maxX - 1e-9 - originX) * this.invCellSize)
		const endY = Math.floor((maxY - 1e-9 - originY) * this.invCellSize)

		// Clamp to grid bounds
		const clampedStartX = Math.max(0, startX)
		const clampedStartY = Math.max(0, startY)
		const clampedEndX = Math.min(this.gridWidth - 1, endX)
		const clampedEndY = Math.min(this.gridHeight - 1, endY)

		let added = false
		for (let y = clampedStartY; y <= clampedEndY; y++) {
			for (let x = clampedStartX; x <= clampedEndX; x++) {
				const cellIndex = y * this.gridWidth + x
				if (this._addNode(cellIndex, entityId, chunkId, entityIndex)) {
					added = true
				} else {
					// Grid is full, stop trying to add.
					return added
				}
			}
		}
		return added
	}

	/**
	 * Internal helper to add a node to a cell's linked list.
	 * @private
	 */
	_addNode(cellIndex, entityId, chunkId, entityIndex) {
		const nodeIndex = this.allocatorView[0]

		// Overflow check
		if (nodeIndex >= this.maxNodes) {
			console.warn(`SpatialHashGrid ran out of nodes. Max: ${this.maxNodes}. Some entities were not added.`)
			return false
		}

		this.allocatorView[0]++

		// Get the current head of the linked list for this cell
		const headIndex = this.gridCellsView[cellIndex]

		// Write the new node's data
		this.nodeEntityIdView[nodeIndex * NODE_STRIDE_U64] = entityId
		this.nodeNextIndexView[nodeIndex * NODE_STRIDE_I32 + 2] = headIndex // nextIndex is at byte 8
		this.nodeDataView[nodeIndex * NODE_STRIDE_U16 + 6] = chunkId // chunkId is at byte 12
		this.nodeDataView[nodeIndex * NODE_STRIDE_U16 + 7] = entityIndex // entityIndex is at byte 14

		// Prepend the new node by updating the cell's head pointer
		this.gridCellsView[cellIndex] = nodeIndex

		return true
	}

	/**
	 * Queries the grid for entities within a given rectangular area.
	 * @param {number} minX - The minimum world X coordinate of the query box.
	 * @param {number} minY - The minimum world Y coordinate of the query box.
	 * @param {number} maxX - The maximum world X coordinate of the query box.
	 * @param {number} maxY - The maximum world Y coordinate of the query box.
	 * @param {object} resultBuffer - An object with typed arrays to which the results will be written.
	 * The object should have `count`, `capacity`, `entityIds`, `chunkIds`, `entityIndices`.
	 * The caller is responsible for deduplication.
	 */
	queryBox(minX, minY, maxX, maxY, resultBuffer) {
		const [originX, originY] = this.gridOriginView

		// Reset the count for this new query.
		resultBuffer.count = 0

		// Convert world coordinates to grid cell coordinates
		const startX = Math.floor((minX - originX) * this.invCellSize)
		const startY = Math.floor((minY - originY) * this.invCellSize)
		// The AABB is a half-open interval [min, max), so the end coordinate should not be included
		// if it lies exactly on a boundary. Subtracting a small epsilon handles this robustly.
		const endX = Math.floor((maxX - 1e-9 - originX) * this.invCellSize)
		const endY = Math.floor((maxY - 1e-9 - originY) * this.invCellSize)

		// Clamp to grid bounds
		const clampedStartX = Math.max(0, startX)
		const clampedStartY = Math.max(0, startY)
		const clampedEndX = Math.min(this.gridWidth - 1, endX)
		const clampedEndY = Math.min(this.gridHeight - 1, endY)

		for (let y = clampedStartY; y <= clampedEndY; y++) {
			for (let x = clampedStartX; x <= clampedEndX; x++) {
				const cellIndex = y * this.gridWidth + x
				this._traverseCell(cellIndex, resultBuffer)
			}
		}
	}

	/**
	 * Queries the grid for entities within a given radius.
	 * This performs a broad-phase query using the circle's bounding box.
	 * @param {number} x - The world X coordinate of the circle's center.
	 * @param {number} y - The world Y coordinate of the circle's center.
	 * @param {number} radius - The radius of the circle.
	 * @param {object} resultBuffer - An object with typed arrays to which the results will be written.
	 * The object should have `count`, `capacity`, `entityIds`, `chunkIds`, `entityIndices`.
	 * The caller is responsible for deduplication.
	 */
	queryRadius(x, y, radius, resultBuffer) {
		this.queryBox(x - radius, y - radius, x + radius, y + radius, resultBuffer)
	}

	/**
	 * Traverses the linked list for a given cell and adds all entity data to the result object.
	 * @private
	 */
	_traverseCell(cellIndex, resultBuffer) {
		let nodeIndex = this.gridCellsView[cellIndex]
		const { entityIds, chunkIds, entityIndices, capacity } = resultBuffer

		while (nodeIndex !== -1) {
			const entityId = this.nodeEntityIdView[nodeIndex * NODE_STRIDE_U64]

			// Deduplicate: an entity overlapping multiple grid cells is stored once
			// per cell. Skip if this entityId is already in the result buffer.
			let isDuplicate = false
			for (let j = 0; j < resultBuffer.count; j++) {
				if (entityIds[j] === entityId) {
					isDuplicate = true
					break
				}
			}
			if (isDuplicate) {
				nodeIndex = this.nodeNextIndexView[nodeIndex * NODE_STRIDE_I32 + 2]
				continue
			}

			if (resultBuffer.count >= capacity) {
				console.warn(`SpatialHashGrid query result limit (${capacity}) reached. Some entities may be missed.`)
				return
			}

			const currentIndex = resultBuffer.count
			entityIds[currentIndex] = entityId
			chunkIds[currentIndex] = this.nodeDataView[nodeIndex * NODE_STRIDE_U16 + 6]
			entityIndices[currentIndex] = this.nodeDataView[nodeIndex * NODE_STRIDE_U16 + 7]
			resultBuffer.count++

			nodeIndex = this.nodeNextIndexView[nodeIndex * NODE_STRIDE_I32 + 2]
		}
	}
}
