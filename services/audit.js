// Append-only record of who changed what. A failure here is logged but never blocks the change itself.
const AuditLog = require('../models/auditLogModel');

const SKIP_IN_DIFF = new Set(['_id', '__v', 'updatedBy', 'updatedAt', 'qrLink', 'qr']);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Field-level before/after for the keys that were actually written.
function diff(before, after) {
	const changes = {};
	for (const key of Object.keys(after || {})) {
		if (SKIP_IN_DIFF.has(key)) continue;
		if (!same(before ? before[key] : undefined, after[key])) {
			changes[key] = { from: before ? before[key] : undefined, to: after[key] };
		}
	}
	return changes;
}

async function record({ ctx, action, entity, entityNo, changes, note }) {
	const actor = (ctx && ctx.actor) || {};
	try {
		await AuditLog.create({
			actorId: actor.userId, actorName: actor.name, actorRole: actor.role,
			via: (ctx && ctx.via) || 'web',
			action, entity, entityNo, changes, note,
		});
	} catch (err) {
		console.error('Audit log write failed:', err.message || err);
	}
}

module.exports = { record, diff };
