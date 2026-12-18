# JavaScript Hybrid ECS Game Engine Thing

## Table of Contents

- [Vision & Principles](#vision--principles)
- [Tech Stack](#tech-stack)
- [Architecture](#architecture)
- [Key Features](#key-features)
- [Acknowledgements](#acknowledgements)

## Current Stage:

Experimental, constantly changing. Expect breaking changes and bugs.

## Potential future improvements:

- Thread safe everything that could \ should be thread safe.
- Parallelize more stuffs.
- GPU compute tasks.
- HMR
- Dynamic Graph.
- Demo and proper documentation
- Maybe a little bit nicer DX at some point.
- Pray [proposal-structs](https://github.com/tc39/proposal-structs) is implemented.

## Vision & Principles

Long-term vision is to build a high-performance, **data-oriented**, and **parallel** Entity-Component-System (ECS) in JavaScript.

#### Guiding Principles

1.  **Performance Over "Comfort"**: Design decisions always prioritize raw performance and efficient data access patterns over comfy API.

2.  **Maximum Developer Control**: Provide as many tools and much control to developers as possible.

3.  **Zero-Cost Abstractions (Pay Only For What You Use)**: Actively avoiding adding features to the core engine if they impose runtime performance penalty on _all_ users, regardless of whether they use the feature. New abstractions are only acceptable if they have a negligible or zero-cost runtime cost for those who don't opt into them.

## Tech Stack

- **Electron**: Main application framework.
- **Vanilla JavaScript**: Core language.

## Architecture

- **Entity**: ID representing a game object.
- **Component**: Schema defining data layout for entities, within systems used as TypeID.
- **Archetype**: All entities with same set of components belong to same archetype.
- **[System](app/client/Systems)**: Module containing one or more **tasks** (registered via `ecs.registerTask`).
- **[Kernel](app/client/Kernels)**: Pure function containing logic designed to be run in parallel on worker threads.
- **[Manager](app/client/Managers)**: A class that owns a resource and provides an API to interact with it.

## Key Features

### [Component Schemas](app/client/Components/)

Components are defined as plain JavaScript objects that act as a schema, dictating how data is stored.

- **`playerTag` (Tag Component):**

```javascript
export const playerTag = {}
```

- **`health` (Primitive Types):**

```javascript
export const health = {
	value: { type: 'f32', default: 100 },
	max: { type: 'f32', default: 100 },
}
```

- **`name` (String):**

```javascript
export const name = {
	name: { type: 'string', default: 'No Name' },
}
```

**Schema Types:**

- **Primitives**: `f64`, `f32`, `i32`, `u32`, `i16`, `u16`, `i8`, `u8`, `u64`.
- **`string`**: Interned string data, stored as a `u32` reference.
- **`enum`**: For mutually exclusive states, defined with a key-value object.
- **`bitmask`**: For properties that can have multiple states simultaneously.
- **`flat_array`**: For fixed-size collections of simple data.
- **Tag Components**: An empty schema `{}` that serves only as a marker for queries.

**[Systems](app/client/Systems):** - bundles of tasks and related data or whatever else developer wants to define as a system.

### Queries

Used to find and iterate over groups of entities that possess a specific set of components.

**Query Types:**

**Basic Queries**:

- **`with`**: Components that must be present.
- **`without`**: Components that must _not_ be present.
- **`any`**: A list of components where at least one must be present.

**Reactive**:

- **`modified`**: Component's data has been modified.
- **`added`**: Component was added.
- **`removed`**:Component has been removed.

**Querying for Entities**

Queries are created at module scope via `getQuery` from `@core/ecs.js`. Task functions import the helpers they need:

```javascript
import { getQuery, getComponentData, getChunkSize, getEntities } from '@core/ecs.js'

const enemyQuery = getQuery({ with: [position, movementIntent] })

const enemyChunkIds = enemyQuery.getChunks()

for (let i = 0; i < enemyChunkIds.length; i++) {
	const chunkId = enemyChunkIds[i]
	// Get typed array access to component data for this chunk.
	const enemyPositions = getComponentData(chunkId, position)
	const enemyIntents = getComponentData(chunkId, movementIntent)
	const chunkSize = getChunkSize(chunkId)

	for (let j = 0; j < chunkSize; j++) {
		// Directly read from and write to component data arrays.
		enemyIntents.desiredX[j] = playerX - enemyPositions.x[j]
		enemyIntents.desiredY[j] = playerY - enemyPositions.y[j]
	}
}
```

For a complete list of available methods, see `Query.js` and `@core/ecs.js`.

### Parallelism: Tasks and Kernels

Engine uses a task-based parallel job scheduler. All work is defined as **Tasks**, registered via `ecs.registerTask()`.

- **Task**: An atomic unit of work. One of three types:
  - `main_thread` — runs on the main thread once per frequency tick.
  - `partitioner` — runs on the main thread during a pre-pass and emits parallel kernel jobs.
  - `kernel` — parallel tasks - thread safe tasks, which can be executed on any thread.
- **Kernel Module** (`/app/client/Kernels/*.js`): A plain JavaScript module containing a pure kernel function.

**Task Definition:**

Init group - runs first on engine startup.

```js
ecs.registerTask({
	name: 'EnemyAI Init',
	frequency: 'init',
	type: 'main_thread',
	function: () => {},
})
```

Main thread-only task - logic group runs on fixed timestep (logic group).

```js
ecs.registerTask({
	name: 'EnemyAI',
	frequency: 'logic',
	type: 'main_thread',
	reads: [position, aiParameters],
	writes: movementIntent, // array wrapper optional for single item.
	function: ({ frameCounter }) => {},
})
```

Parallel tasks.

```js
// Kernel functions live in /app/client/Kernels/*.js and are resolved by numeric ID.
const { moveEnemiesKernel } = ecs.getKernelIDs()

// Component IDs used in reads/writes declarations.
const { position, velocity } = ecs.getComponentIDs()

const query = getQuery({ with: [position, velocity] })

// 1. Kernel task: pure per-chunk work; thread-safe, can run on any thread.
const MoveEntitiesKernel = ecs.registerTask({
	name: 'MoveEntitiesKernel',
	frequency: 'logic', // 'init' | 'logic' | 'pre-render' | 'render' | <number>
	type: 'kernel',
	kernel: moveEnemiesKernel,
	reads: [velocity],
	writes: [position],
})

// 2. Partitioner: runs on the main thread in a pre-pass and emits one kernel job per chunk.

// Scheduler needs to know all jobs before execution of individual group.
const PARTITION_TASK = ecs.registerTask({
	name: 'Partition',
	frequency: 'logic',
	type: 'partitioner',
	function: writer => {
		// Schedule one kernel job per matching chunk.
		writer.scheduleQuery(query, MoveEntitiesKernel)
	},
})
```

- `frequency` is **per-task**: `'init'` (once pre-loop), `'logic'` (fixed timestep), `'pre-render'`, `'render'`, or a number (N executions/sec).
- `reads`/`writes` declare component access; the scheduler derives data-flow dependencies automatically at the task level.
- Explicit ordering between tasks is declared in the `taskOrdering` manifest in `systemConfig.js` (chains of task names).
- Tasks self-register at import time. Only files listed in `systemConfig.systemSchedule` are imported.

**Kernel Function:**

```js
export function moveEnemiesKernel(chunkId, taskContext, kernelContext) {
	// `position` and `velocity` are module-scoped component IDs (from `ecs.getComponentIDs()`).
	// `self.kernel` is the global `Kernel` instance available to kernels on any thread.
	const positions = self.kernel.getComponentData(chunkId, position)
	const velocities = self.kernel.getComponentData(chunkId, velocity)
	const chunkSize = self.kernel.getChunkSize(chunkId)

	for (let i = 0; i < chunkSize; i++) {
		positions.x[i] += velocities.x[i]
		positions.y[i] += velocities.y[i]
	}
}
```

**System API** (task functions import these directly from `@core/ecs.js`):

All structural changes to entities (creation, deletion, adding/removing components) are deferred using an `EntityCommandBuffer`. Named helpers:

- **`compile()`**: Creates a reusable binary payload from an object or prefab name.
- **`createEntity(payload, count, layer)` / `createEntitySilent()`**: Deferred creation via command buffer (placeholder ID, available after flush).
- **`instantiate(payload, version)` / `instantiateSilent()`**: Instant creation — entity exists immediately with a real ID.
- **`instantiateEntities(payload, count, version)` / `instantiateEntitiesSilent()`**: Instant bulk creation — N entities immediately.
- **`addComponent()` / `setComponents()` / `removeComponent()` / `destroyEntity()`**: Command-buffer mutations.
- **`getQuery()`**: Retrieves a cached query.
- Mask/dirty helpers: `markComponentDirty`, `markEntityDirty`, `getDirty`, `getMaskId`, etc.

`ecs.flush()` applies all deferred command buffer changes (called automatically by the Scheduler between frame groups; manual flush is available for tests and custom sync points).

### Instant vs Deferred Creation

Two creation APIs exist with different timing semantics:

- **`ecs.instantiate(source, overrides?)`** — Immediate. Accepts a pre-compiled SoA payload, a prefab name (string), or a component data object. Executes synchronously via `EntityManager`, returning a real entity ID the caller can use in the same tick. Use when the entity must exist right away (e.g., init tasks reading entity location).
- **`ecs.createEntity(payload, count, layer)`** — Deferred. Records a command buffer entry; returns a placeholder ID. The entity exists only after `flush()` runs. Use for normal frame updates where a one-frame delay is acceptable.

Both `ecs.instantiate` variants accept a pre-compiled SoA payload from `payloadCompiler.compile()`, or a raw prefab name / component object that is compiled automatically. An optional `overrides` object can be passed as the last argument to override component values.

### Frame Lifecycle & Deferred Commands

Engine executes tasks in distinct groups within a single frame, each with a specific purpose and timing. A task's `frequency` in its `registerTask` call determines which group it belongs to.

The frame lifecycle proceeds in this fixed order:

1.  **Logic Group (`frequency: 'logic'`)**
    - **When:** Runs on a fixed, deterministic timestep (e.g., 60 times per second), independent of the frame rate. If the game lags, this group may run multiple times in a single frame to catch up.
    - **Context:** Receives a constant `deltaTime` (e.g., `1/60`).
    - **Purpose:** All core gameplay logic (physics, AI, state changes) should be here to ensure deterministic and frame-rate-independent behavior.

2.  **Timed Groups (`frequency: <number>`)**
    - **When:** Runs on a timer (e.g., `frequency: 10` runs 10 times per second).
    - **Context:** Receives a variable `deltaTime`.
    - **Purpose:** For infrequent logic that doesn't need to run every frame.

3.  **Pre-Render Group (`frequency: 'pre-render'`)**
    - **When:** Runs once per frame, just before rendering.
    - **Context:** Receives a variable `deltaTime` and an `alpha` value (0.0 to 1.0) for interpolating between logic ticks, ensuring smooth motion.
    - **Purpose:** ECS systems that prepare render data (transforms, sprite factories, camera culling).

4.  **Render Group (`frequency: 'render'`)**
    - **When:** Runs once per frame, after pre-render.
    - **Purpose:** GPU submission.

Post-render and custom groups - not yet implemented.

#### Command Buffer Execution Point

All deferred commands recorded by tasks (e.g., `createEntity`, `addComponent`, `destroyEntity`) are executed automatically in a single batch **between the Logic Group and the Pre-Render Group**. This ensures that all structural changes from gameplay logic are completed before any rendering-related systems run.

### Prefab Definitions

Engine uses a **manifest-driven** approach for prefabs. A central manifest ([`prefabs.manifest.json`](app/client/Data/prefabs.manifest.json)) maps a human-readable `prefabName` to a `.json` file. This decouples game logic from the file system.

```javascript
const sword = ecs.instantiate('obsidian_sword', {
	/* component overrides */
})
```

### Immediate API: `ecs` Object

For debugging, testing, and setup, the global `ecs` object provides an immediate-mode API. These operations execute instantly and are less performant than using the deferred `commands` inside systems. This API should not be used in performance-critical code.

**Getting Numeric IDs**

```javascript
// Get a map of all component names to their numeric Type IDs.
const { position, velocity } = ecs.getComponentIDs()

// Get a numeric Type ID for a component by its string name.
const positionId = ecs.getComponentTypeIDByName('position')

// Get a map of kernel function names to their numeric IDs.
const { pathfindingKernel } = ecs.getKernelIDs()
```

**Immediate Commands** - slow path, meant for debug \ testing or anything where performance does not matter. Commands executed right away.

```javascript
// Create an entity with components (immediate):
const newId = ecs.createEntityImmediate({ position: { x: 10, y: 20 } })

// Or compile a payload then create instantly via ecs:
const payload = payloadCompiler.compile({ position: { x: 10, y: 20 } })
const newId = ecs.instantiate(payload)

// Add/remove components (immediate, string-based):
ecs.addComponentImmediate(newId, 'health', { value: 100 })
ecs.removeComponentImmediate(newId, 'position')

// Set component data (immediate, string-based):
ecs.setComponentImmediate(newId, 'health', { value: 50 })

// Get component data (immediate, string-based):
const health = ecs.getComponentByName(newId, 'health')

// Check if entity has a component:
ecs.hasComponentByName(newId, 'health')
ecs.hasComponent(newId, healthId) // by numeric type ID

// Destroy an entity (immediate):
ecs.destroyEntityImmediate(newId)
```

### Dynamic Component Registration

Components are normally discovered automatically by scanning the `app/client/Components/` folder at startup. You can also register component schemas manually or dynamically at any time after the engine has started:

```javascript
// Register a single component
ecs.registerComponent('health', {
	value: { type: 'f32', default: 100 },
	max: { type: 'f32', default: 100 },
})

// Bulk-register several components at once
ecs.registerComponents([
	{ name: 'shield', schema: { value: { type: 'f32', default: 50 } } },
	{ name: 'mana', schema: { current: { type: 'f32', default: 100 } } },
])
```

## Acknowledgements

Inspired by ECS engines like Unity DOTS and Bevy.
