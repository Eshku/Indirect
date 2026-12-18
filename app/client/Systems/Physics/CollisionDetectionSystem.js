const { engine } = await import(`@client/Engine.js`)
const ecs = await import('@core/ecs.js')
const { physicsManager } = engine.getManagers()

const { PhysicsLayers } = await import(`@managers/PhysicsManager/PhysicsManager.js`)

const {
	position,
	rotation,
	circleCollider,
	boxCollider,
	orientedBoxCollider,
	collisionLayer,
	damageCollisionBuffer,
	aabb,
	lifecycleState,
} = ecs.getComponentIDs()

const LIFECYCLE = ecs.getConstantsForProperty(lifecycleState, 'state')

// The maximum number of entities a single spatial query can return.
const MAX_QUERY_RESULTS = 1024
// Separating Axis Theorem (SAT) buffers: max corners / axes for the shapes we test.
const MAX_CORNERS = 4
const MAX_AXES = 4

/**
 * Performs collision detection for all collidable entities.
 * This system uses the SpatialHashGrid for broad-phase culling and then performs
 * narrow-phase checks on potential pairs. Collision results are written to each
 * entity's `CollisionBuffer` component for other systems to react to.
 */

let grid = null
let collisionMatrix = null

const damageableQuery = ecs.getQuery({
	with: [damageCollisionBuffer, lifecycleState],
})

// Query for "aggressors" - entities that initiate collision checks (player, projectiles).
// This is the key optimization: we iterate over the small set of aggressors, not the large set of all enemies.
const aggressorQuery = ecs.getQuery({
	with: [position, collisionLayer, aabb, lifecycleState],
	any: [circleCollider, boxCollider, orientedBoxCollider], // Must have a shape
})

let positionId = position
let rotationId = rotation
let circleColliderId = circleCollider
let boxColliderId = boxCollider
let orientedBoxColliderId = orientedBoxCollider
let collisionLayerId = collisionLayer
let damageCollisionBufferId = damageCollisionBuffer
let aabbId = aabb
let isActiveMaskId = ecs.getMaskId('isActive')

let scratchBuffer = ecs.createScratchBuffer()
let spatialQueryResult = {
	count: 0,
	capacity: MAX_QUERY_RESULTS,
	entityIds: new BigUint64Array(MAX_QUERY_RESULTS),
	chunkIds: new Uint16Array(MAX_QUERY_RESULTS),
	entityIndices: new Uint16Array(MAX_QUERY_RESULTS),
}
let cornersA_X = new Float32Array(MAX_CORNERS)
let cornersA_Y = new Float32Array(MAX_CORNERS)
let cornersB_X = new Float32Array(MAX_CORNERS)
let cornersB_Y = new Float32Array(MAX_CORNERS)
let axes_X = new Float32Array(MAX_AXES)
let axes_Y = new Float32Array(MAX_AXES)
let projectionA = new Float32Array(2)
let projectionB = new Float32Array(2)

// -- reactive tracking --
let modifiedChunks = new Set()

ecs.registerTask({
	name: 'CollisionDetection Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {
		grid = engine.getSpatialHashGrid()

		// Get the global collision matrix.
		const collisionMatrixSAB = physicsManager.getCollisionMatrixSAB()
		collisionMatrix = new Uint32Array(collisionMatrixSAB)

		// Cache component type IDs for fast access.
		positionId = position
		rotationId = rotation
		circleColliderId = circleCollider
		boxColliderId = boxCollider
		orientedBoxColliderId = orientedBoxCollider
		collisionLayerId = collisionLayer
		damageCollisionBufferId = damageCollisionBuffer // This is the only buffer we write to now

		// Reusable objects to reduce garbage collection pressure in the update loop.
		spatialQueryResult = {
			count: 0,
			capacity: MAX_QUERY_RESULTS,
			entityIds: new BigUint64Array(MAX_QUERY_RESULTS),
			chunkIds: new Uint16Array(MAX_QUERY_RESULTS),
			entityIndices: new Uint16Array(MAX_QUERY_RESULTS),
		}

		// --- Reusable buffers for SAT calculations ---
		// Buffers for corner coordinates of two shapes
		cornersA_X = new Float32Array(MAX_CORNERS)
		cornersA_Y = new Float32Array(MAX_CORNERS)
		cornersB_X = new Float32Array(MAX_CORNERS)
		cornersB_Y = new Float32Array(MAX_CORNERS)

		// Buffers for separating axes
		axes_X = new Float32Array(MAX_AXES)
		axes_Y = new Float32Array(MAX_AXES)

		// Buffers for projection results [min, max]
		projectionA = new Float32Array(2)
		projectionB = new Float32Array(2)

		// A set to track which chunks have had their collision buffers modified this frame.
		// This is used for broad-phase dirty marking for reactive systems.
		modifiedChunks = new Set()
	},
})

ecs.registerTask({
	name: 'CollisionDetection',
	frequency: 'logic',
	type: 'main_thread',

	reads: [position, rotation, circleCollider, boxCollider, orientedBoxCollider, collisionLayer, aabb],
	writes: [damageCollisionBuffer],
	function: () => {
		modifiedChunks.clear()

		// --- Pass 1: Clear Buffers ---
		// Reset the collision count for all entities from the previous frame.
		const damageableChunkIds = damageableQuery.getChunks()
		for (const chunkId of damageableChunkIds) {
			const damageBuffers = ecs.getComponentData(chunkId, damageCollisionBufferId)
			if (damageBuffers) {
				const activeCount = ecs.getIndicesFromMask(isActiveMaskId, chunkId, scratchBuffer)

				for (let i = 0; i < activeCount; i++) {
					const indexInChunk = scratchBuffer[i]
					damageBuffers.count[indexInChunk] = 0
				}
			}
		}

		// --- Pass 2: Detect and Record Collisions ---
		// This is the aggressor-driven loop. We only iterate over players and projectiles.
		const aggressorChunkIds = aggressorQuery.getChunks()
		for (const chunkIdA of aggressorChunkIds) {
			const aabbsA = ecs.getComponentData(chunkIdA, aabbId)
			const layersA = ecs.getComponentData(chunkIdA, collisionLayerId)
			const entitiesA = ecs.getEntities(chunkIdA)
			const activeCountA = ecs.getIndicesFromMask(isActiveMaskId, chunkIdA, scratchBuffer)

			for (let i = 0; i < activeCountA; i++) {
				const indexA = scratchBuffer[i]
				// If this entity is an enemy, skip it. Enemies don't initiate checks in this model.
				const groupA = layersA.group[indexA]
				if (groupA === PhysicsLayers.ENEMY) {
					continue
				}

				const entityAId = entitiesA[indexA]
				// Broad-phase: Get potential colliders from the grid.
				// The queryBox method now resets the count internally.
				grid.queryBox(
					aabbsA.minX[indexA],
					aabbsA.minY[indexA],
					aabbsA.maxX[indexA],
					aabbsA.maxY[indexA],
					spatialQueryResult,
				)

				// Narrow-phase: Check each potential pair.
				for (let j = 0; j < spatialQueryResult.count; j++) {
					const chunkIdB = spatialQueryResult.chunkIds[j]
					const entityBId = spatialQueryResult.entityIds[j]

					// Self-collision check. The upper-triangle check is no longer needed
					// because our outer loop is only aggressors.
					if (entityAId === entityBId) {
						continue
					}

					// The grid can contain entities that don't have a collision buffer.
					// We must check that the neighbor has at least one buffer before trying to process it.
					// This check is crucial because the spatial hash grid is populated with all collidables,
					// but our primary query is only for entities that can receive events.
					if (!ecs.getComponentData(chunkIdB, damageCollisionBufferId)) {
						continue
					}

					const layersB = ecs.getComponentData(chunkIdB, collisionLayerId)
					const indexBInChunk = spatialQueryResult.entityIndices[j]

					// Layer mask check: see if the entities' layers allow them to interact.
					const groupB = layersB.group[indexBInChunk]

					// Look up the masks from the global collision matrix.
					const canACollideB = (collisionMatrix[groupA] & groupB) !== 0
					const canBCollideA = (collisionMatrix[groupB] & groupA) !== 0

					if (canACollideB && canBCollideA) {
						_checkAndRecordCollision(chunkIdA, indexA, chunkIdB, indexBInChunk, entityAId, entityBId)
					}
				}
			}
		}

		// --- Pass 3: Broad-Phase Dirty Marking ---
		// Mark all chunks that had collisions written to them as dirty for reactive systems.
		for (const chunkId of modifiedChunks) {
			ecs.markComponentDirty(chunkId, damageCollisionBufferId)
		}
	},
})

function _checkAndRecordCollision(chunkIdA, indexA, chunkIdB, indexB, entityAId, entityBId) {
	// --- Gather all necessary component data without creating objects ---
	const posA = ecs.getComponentData(chunkIdA, positionId)
	const posB = ecs.getComponentData(chunkIdB, positionId)

	const circleA = ecs.getComponentData(chunkIdA, circleColliderId)
	const circleB = ecs.getComponentData(chunkIdB, circleColliderId)
	const boxA = ecs.getComponentData(chunkIdA, boxColliderId)
	const boxB = ecs.getComponentData(chunkIdB, boxColliderId)
	const aabbA = ecs.getComponentData(chunkIdA, aabbId)
	const aabbB = ecs.getComponentData(chunkIdB, aabbId)
	const obbA = ecs.getComponentData(chunkIdA, orientedBoxColliderId)
	const obbB = ecs.getComponentData(chunkIdB, orientedBoxColliderId)

	// This is the data-oriented narrow-phase. We add optimized checks for common pairs.
	// The order of checks matters; we start with the most common pairs.

	// Case 1: Circle vs Circle
	if (circleA && circleB) {
		const dx = posA.x[indexA] - posB.x[indexB]
		const dy = posA.y[indexA] - posB.y[indexB]
		const distSq = dx * dx + dy * dy

		const radiusA = circleA.radius[indexA]
		const radiusB = circleB.radius[indexB]
		const radiiSum = radiusA + radiusB

		if (distSq <= radiiSum * radiiSum) {
			// Collision detected! Record it for both entities.
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 2: Box vs Box (AABB vs AABB)
	else if (boxA && boxB) {
		// The AABBs are pre-calculated by SpatialHashingSystem.
		if (
			aabbA.minX[indexA] < aabbB.maxX[indexB] &&
			aabbA.maxX[indexA] > aabbB.minX[indexB] &&
			aabbA.minY[indexA] < aabbB.maxY[indexB] &&
			aabbA.maxY[indexA] > aabbB.minY[indexB]
		) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 3: Circle vs Box
	else if (circleA && boxB) {
		const circleX = posA.x[indexA]
		const circleY = posA.y[indexA]
		const circleRadius = circleA.radius[indexA]

		const boxMinX = aabbB.minX[indexB]
		const boxMinY = aabbB.minY[indexB]
		const boxMaxX = aabbB.maxX[indexB]
		const boxMaxY = aabbB.maxY[indexB]

		const closestX = Math.max(boxMinX, Math.min(circleX, boxMaxX))
		const closestY = Math.max(boxMinY, Math.min(circleY, boxMaxY))

		const dx = circleX - closestX
		const dy = circleY - closestY
		const distanceSq = dx * dx + dy * dy

		if (distanceSq < circleRadius * circleRadius) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 4: Box vs Circle
	else if (boxA && circleB) {
		const circleX = posB.x[indexB]
		const circleY = posB.y[indexB]
		const circleRadius = circleB.radius[indexB]

		const boxMinX = aabbA.minX[indexA]
		const boxMinY = aabbA.minY[indexA]
		const boxMaxX = aabbA.maxX[indexA]
		const boxMaxY = aabbA.maxY[indexA]

		const closestX = Math.max(boxMinX, Math.min(circleX, boxMaxX))
		const closestY = Math.max(boxMinY, Math.min(circleY, boxMaxY))

		const dx = circleX - closestX
		const dy = circleY - closestY
		const distanceSq = dx * dx + dy * dy

		if (distanceSq < circleRadius * circleRadius) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 5: OBB vs OBB
	else if (obbA && obbB) {
		if (_checkOBBvsOBB(chunkIdA, indexA, chunkIdB, indexB)) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 6: OBB vs Circle
	else if (obbA && circleB) {
		if (_checkOBBvsCircle(chunkIdA, indexA, chunkIdB, indexB)) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 7: Circle vs OBB
	else if (circleA && obbB) {
		// Just swap the arguments for the check
		if (_checkOBBvsCircle(chunkIdB, indexB, chunkIdA, indexA)) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 8: OBB vs Box (AABB)
	else if (obbA && boxB) {
		if (_checkOBBvsAABB(chunkIdA, indexA, chunkIdB, indexB)) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
	// Case 9: Box (AABB) vs OBB
	else if (boxA && obbB) {
		// Just swap the arguments for the check
		if (_checkOBBvsAABB(chunkIdB, indexB, chunkIdA, indexA)) {
			_addCollision(chunkIdA, indexA, entityBId)
			_addCollision(chunkIdB, indexB, entityAId)
		}
		return // Handled
	}
}

function _getOBBCorners(out_cornersX, out_cornersY, posX, posY, width, height, angle) {
	const halfW = width / 2
	const halfH = height / 2
	const cos = Math.cos(angle)
	const sin = Math.sin(angle)

	// Local corner vectors (unrolled for performance)
	const localX = [-halfW, halfW, halfW, -halfW]
	const localY = [-halfH, -halfH, halfH, halfH]

	// Rotate and translate to world coordinates, writing directly to output buffers
	for (let i = 0; i < 4; i++) {
		const lx = localX[i]
		const ly = localY[i]
		out_cornersX[i] = posX + lx * cos - ly * sin
		out_cornersY[i] = posY + lx * sin + ly * cos
	}
}

function _projectCornersOntoAxis(out_projection, cornersX, cornersY, axisX, axisY) {
	let min = Infinity
	let max = -Infinity
	for (let i = 0; i < 4; i++) {
		const projection = cornersX[i] * axisX + cornersY[i] * axisY
		if (projection < min) min = projection
		if (projection > max) max = projection
	}
	out_projection[0] = min
	out_projection[1] = max
}

function _projectCircleOntoAxis(out_projection, circleX, circleY, radius, axisX, axisY) {
	const centerProjection = circleX * axisX + circleY * axisY
	out_projection[0] = centerProjection - radius
	out_projection[1] = centerProjection + radius
}

function _checkOBBvsOBB(chunkIdA, indexA, chunkIdB, indexB) {
	const posA = ecs.getComponentData(chunkIdA, positionId)
	const obbA = ecs.getComponentData(chunkIdA, orientedBoxColliderId)
	const rotA = ecs.getComponentData(chunkIdA, rotationId)
	const posB = ecs.getComponentData(chunkIdB, positionId)
	const obbB = ecs.getComponentData(chunkIdB, orientedBoxColliderId)
	const rotB = ecs.getComponentData(chunkIdB, rotationId)

	// Get corners for both OBBs into reusable buffers
	_getOBBCorners(
		cornersA_X,
		cornersA_Y,
		posA.x[indexA],
		posA.y[indexA],
		obbA.width[indexA],
		obbA.height[indexA],
		rotA.angle[indexA],
	)
	_getOBBCorners(
		cornersB_X,
		cornersB_Y,
		posB.x[indexB],
		posB.y[indexB],
		obbB.width[indexB],
		obbB.height[indexB],
		rotB.angle[indexB],
	)

	// Get axes for both OBBs into reusable buffers
	const angleA = rotA.angle[indexA]
	axes_X[0] = Math.cos(angleA)
	axes_Y[0] = Math.sin(angleA)
	axes_X[1] = -axes_Y[0] // -sin(angleA)
	axes_Y[1] = axes_X[0] // cos(angleA)

	const angleB = rotB.angle[indexB]
	axes_X[2] = Math.cos(angleB)
	axes_Y[2] = Math.sin(angleB)
	axes_X[3] = -axes_Y[2] // -sin(angleB)
	axes_Y[3] = axes_X[2] // cos(angleB)

	// Check all 4 axes
	for (let i = 0; i < 4; i++) {
		const axisX = axes_X[i]
		const axisY = axes_Y[i]

		_projectCornersOntoAxis(projectionA, cornersA_X, cornersA_Y, axisX, axisY)
		_projectCornersOntoAxis(projectionB, cornersB_X, cornersB_Y, axisX, axisY)

		const minA = projectionA[0],
			maxA = projectionA[1]
		const minB = projectionB[0],
			maxB = projectionB[1]

		if (maxA < minB || maxB < minA) {
			return false // Found a separating axis
		}
	}

	return true // No separating axis found
}

function _checkOBBvsCircle(obbChunkId, obbIndex, circleChunkId, circleIndex) {
	const posO = ecs.getComponentData(obbChunkId, positionId)
	const obb = ecs.getComponentData(obbChunkId, orientedBoxColliderId)
	const rotO = ecs.getComponentData(obbChunkId, rotationId)
	const posC = ecs.getComponentData(circleChunkId, positionId)
	const circle = ecs.getComponentData(circleChunkId, circleColliderId)

	const obbAngle = rotO.angle[obbIndex]
	const circleX = posC.x[circleIndex]
	const circleY = posC.y[circleIndex]
	const circleRadius = circle.radius[circleIndex]

	// Get OBB corners
	_getOBBCorners(
		cornersA_X,
		cornersA_Y,
		posO.x[obbIndex],
		posO.y[obbIndex],
		obb.width[obbIndex],
		obb.height[obbIndex],
		obbAngle,
	)

	// 1. Check OBB's axes
	axes_X[0] = Math.cos(obbAngle)
	axes_Y[0] = Math.sin(obbAngle)
	axes_X[1] = -axes_Y[0]
	axes_Y[1] = axes_X[0]

	for (let i = 0; i < 2; i++) {
		const axisX = axes_X[i]
		const axisY = axes_Y[i]
		_projectCornersOntoAxis(projectionA, cornersA_X, cornersA_Y, axisX, axisY)
		_projectCircleOntoAxis(projectionB, circleX, circleY, circleRadius, axisX, axisY)

		const minA = projectionA[0],
			maxA = projectionA[1]
		const minB = projectionB[0],
			maxB = projectionB[1]

		if (maxA < minB || maxB < minA) {
			return false
		}
	}

	// 2. Check axis from circle center to closest OBB corner
	let closestCornerDistSq = Infinity
	let closestCornerX = 0,
		closestCornerY = 0

	for (let i = 0; i < 4; i++) {
		const cornerX = cornersA_X[i]
		const cornerY = cornersA_Y[i]
		const distSq = (circleX - cornerX) ** 2 + (circleY - cornerY) ** 2
		if (distSq < closestCornerDistSq) {
			closestCornerDistSq = distSq
			closestCornerX = cornerX
			closestCornerY = cornerY
		}
	}

	const axisToCornerX = closestCornerX - circleX
	const axisToCornerY = closestCornerY - circleY
	const len = Math.sqrt(axisToCornerX ** 2 + axisToCornerY ** 2)

	if (len > 0) {
		const invLen = 1 / len
		const axisX = axisToCornerX * invLen
		const axisY = axisToCornerY * invLen

		_projectCornersOntoAxis(projectionA, cornersA_X, cornersA_Y, axisX, axisY)
		_projectCircleOntoAxis(projectionB, circleX, circleY, circleRadius, axisX, axisY)

		const minA = projectionA[0],
			maxA = projectionA[1]
		const minB = projectionB[0],
			maxB = projectionB[1]

		if (maxA < minB || maxB < minA) {
			return false
		}
	}

	return true
}

function _checkOBBvsAABB(obbChunkId, obbIndex, aabbChunkId, aabbIndex) {
	// This is a simplified OBB vs OBB check where the second OBB has an angle of 0.
	const posO = ecs.getComponentData(obbChunkId, positionId)
	const obb = ecs.getComponentData(obbChunkId, orientedBoxColliderId)
	const rotO = ecs.getComponentData(obbChunkId, rotationId)
	const posA = ecs.getComponentData(aabbChunkId, positionId)
	const box = ecs.getComponentData(aabbChunkId, boxColliderId)

	// Get corners for OBB
	_getOBBCorners(
		cornersA_X,
		cornersA_Y,
		posO.x[obbIndex],
		posO.y[obbIndex],
		obb.width[obbIndex],
		obb.height[obbIndex],
		rotO.angle[obbIndex],
	)

	// Get axes for OBB
	const obbAngle = rotO.angle[obbIndex]
	axes_X[0] = Math.cos(obbAngle)
	axes_Y[0] = Math.sin(obbAngle)
	axes_X[1] = -axes_Y[0]
	axes_Y[1] = axes_X[0]

	// Get axes for AABB (world axes)
	axes_X[2] = 1
	axes_Y[2] = 0
	axes_X[3] = 0
	axes_Y[3] = 1

	// AABB corners can be calculated more simply
	const halfW = box.width[aabbIndex] / 2
	const halfH = box.height[aabbIndex] / 2
	const aabbX = posA.x[aabbIndex]
	const aabbY = posA.y[aabbIndex]
	cornersB_X[0] = aabbX - halfW
	cornersB_Y[0] = aabbY - halfH
	cornersB_X[1] = aabbX + halfW
	cornersB_Y[1] = aabbY - halfH
	cornersB_X[2] = aabbX + halfW
	cornersB_Y[2] = aabbY + halfH
	cornersB_X[3] = aabbX - halfW
	cornersB_Y[3] = aabbY + halfH

	// Check all 4 axes
	for (let i = 0; i < 4; i++) {
		const axisX = axes_X[i]
		const axisY = axes_Y[i]

		_projectCornersOntoAxis(projectionA, cornersA_X, cornersA_Y, axisX, axisY)
		_projectCornersOntoAxis(projectionB, cornersB_X, cornersB_Y, axisX, axisY)

		const minA = projectionA[0],
			maxA = projectionA[1]
		const minB = projectionB[0],
			maxB = projectionB[1]

		if (maxA < minB || maxB < minA) {
			return false
		}
	}

	return true
}

function _addCollision(chunkId, indexInChunk, otherEntityId) {
	const buffer = ecs.getComponentData(chunkId, damageCollisionBufferId)
	// If the entity doesn't have the required buffer type, do nothing.
	if (!buffer) return

	const count = buffer.count[indexInChunk]
	const capacity = buffer.capacity[indexInChunk]

	if (count < capacity) {
		switch (count) {
			case 0:
				buffer.event0[indexInChunk] = otherEntityId
				break
			case 1:
				buffer.event1[indexInChunk] = otherEntityId
				break
			case 2:
				buffer.event2[indexInChunk] = otherEntityId
				break
			case 3:
				buffer.event3[indexInChunk] = otherEntityId
				break
			case 4:
				buffer.event4[indexInChunk] = otherEntityId
				break
			case 5:
				buffer.event5[indexInChunk] = otherEntityId
				break
			case 6:
				buffer.event6[indexInChunk] = otherEntityId
				break
			case 7:
				buffer.event7[indexInChunk] = otherEntityId
				break
		}
		buffer.count[indexInChunk]++

		modifiedChunks.add(chunkId)

		ecs.markEntityDirty(chunkId, indexInChunk, damageCollisionBufferId)
	}
}

