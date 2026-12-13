// Fields every record needs for soft delete and "who changed it" tracking.
// Existing documents lack these fields, so always query with { isDeleted: { $ne: true } }.
module.exports = function recordMeta(schema) {
	const fields = {
		isDeleted: { type: Boolean, default: false },
		deletedAt: Date,
		deletedBy: String,
		deleteReason: String,
		createdBy: String,
		updatedBy: String,
	};
	for (const [name, definition] of Object.entries(fields)) {
		if (!schema.path(name)) schema.add({ [name]: definition });
	}
};
