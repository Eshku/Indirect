export const OpCodes = Object.freeze({
	// --- Raw Sortable Commands (Recorded) ---

	// --- Structural Changes (Phase: MODIFY) ---
	ADD_COMPONENT: 11,
	ADD_COMPONENTS: 12, // New command for adding multiple components from a payload
	REMOVE_COMPONENT: 13,
	REMOVE_COMPONENTS: 14, // New command for removing multiple components
	// bulk commands
	BULK_ADD_COMPONENTS: 15,
	BULK_REMOVE_COMPONENTS: 16,
	DESTROY_ENTITY: 17,

		// Silent structural changes
	ADD_COMPONENT_SILENT: 18,
	ADD_COMPONENTS_SILENT: 19,
	REMOVE_COMPONENT_SILENT: 24,
	REMOVE_COMPONENTS_SILENT: 25,
	BULK_REMOVE_COMPONENTS_SILENT: 26,
	DESTROY_ENTITY_SILENT: 27,

	// --- Data-Only Changes (Phase: MODIFY) ---
	SET_COMPONENTS: 21,
	SET_COMPONENTS_SILENT: 22, // for silent SoA updates
	SET_ENTITIES: 23, // for bulk-resetting pooled entities
	SET_ENTITIES_SILENT: 28,
	BULK_ADD_COMPONENTS_SILENT: 29,
	BULK_SET_COMPONENTS: 30, // true bulk: one command, N entities, shared payload
	BULK_SET_COMPONENTS_SILENT: 31,



	// --- Creation (Phase: CREATE) ---
	CREATE: 33, // deferred creation via command buffer (one command, N entities)
	CREATE_SILENT: 34, // deferred silent creation

	// --- Bulk Immediate Commands ---
	// These are special-case commands that are written directly to the compiled stream and bypass the main sort/compile pipeline.
	DESTROY_ENTITIES_IN_CHUNK: 40,
	DESTROY_BY_QUERY: 41,
})
