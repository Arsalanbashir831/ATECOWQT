const mongoose = require('mongoose');

const auditLogSchema = mongoose.Schema({
    at: { type: Date, default: Date.now, index: true },
    actorId: String,
    actorName: String,
    actorRole: String,
    via: { type: String, enum: ['web', 'mcp', 'script'], default: 'web' },
    action: { type: String, required: true }, // create | update | duplicate | softDelete | restore | ...
    entity: { type: String, required: true }, // certificate | operator | card | aasiaCard | report
    entityNo: String,
    changes: mongoose.Schema.Types.Mixed,     // update: { field: { from, to } }; create: { after: {...} }
    note: String
}, { minimize: false });

auditLogSchema.index({ entity: 1, entityNo: 1, at: -1 });

module.exports = mongoose.model('AuditLog', auditLogSchema);
