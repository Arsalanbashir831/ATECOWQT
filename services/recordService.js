// Generic create / update / duplicate / soft-delete / restore for a numbered record type.
// Entity differences live in the config objects in entities.js; web routes and the MCP server
// both call these functions so they follow exactly the same rules.
const crypto = require('crypto');
const media = require('./media');
const audit = require('./audit');
const { nextCount, releaseCount } = require('./numbering');
const { ValidationError, NotFoundError, ConflictError } = require('./errors');
const { duplicateRecordData } = require('../utils/duplicateRecord');

const ALWAYS_PROTECTED = [
	'_id', '__v', 'count', 'createdAt', 'updatedAt',
	'isDeleted', 'deletedAt', 'deletedBy', 'deleteReason', 'createdBy', 'updatedBy',
];

const escapeRegex = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const userId = (ctx) => (ctx && ctx.actor && (ctx.actor.userId || ctx.actor.name)) || 'unknown';
const isBlank = (value) => value === undefined || value === null || String(value).trim() === '';

function createRecordService(cfg) {
	const { Model, idField, imageField, qrField } = cfg;
	const protectedKeys = new Set([...ALWAYS_PROTECTED, idField, imageField, qrField]);

	// Only fields that exist on the schema (and are not system-managed) survive. This is what stops
	// a client from posting `isDeleted`, `count`, `qrLink`... and rewriting them (mass assignment).
	function sanitize(fields) {
		const clean = {};
		for (const [key, value] of Object.entries(fields || {})) {
			if (protectedKeys.has(key) || key.startsWith('$')) continue;
			const type = Model.schema.pathType(key);
			if (type === 'real' || type === 'nested') clean[key] = value;
		}
		// `a.b` next to `a` would make MongoDB reject the $set (path conflict): the parent object wins.
		for (const key of Object.keys(clean)) {
			if (key.includes('.') && Object.keys(clean).some((other) => key.startsWith(`${other}.`))) delete clean[key];
		}
		return clean;
	}

	const assetsFor = (id) => ({ folder: cfg.folder(id), imageId: cfg.imageId(id), qrId: cfg.qrId(id) });

	async function findOrThrow(no) {
		const doc = await Model.findOne({ [idField]: no });
		if (!doc) throw new NotFoundError(`${cfg.label} ${no} not found`);
		return doc;
	}

	// Reserve the next number. Web routes call this before the upload middleware (which needs the number).
	const allocate = async () => cfg.allocate(await nextCount(cfg.counter, Model));
	const release = async (ids) => { try { await releaseCount(cfg.counter, ids && ids.count); } catch (err) { /* a gap is harmless */ } };

	// Fields a caller may set (schema paths minus system-managed ones). Used to give helpful errors.
	function allowedFields() {
		return Object.keys(Model.schema.paths).filter((key) => !protectedKeys.has(key) && Model.schema.pathType(key) === 'real').sort();
	}

	// Keys that sanitize() would silently drop. The MCP tools reject them instead, so an AI is told
	// about a misspelled or forbidden field rather than believing it was saved.
	function rejectedKeys(fields) {
		const kept = sanitize(fields);
		return Object.keys(fields || {}).filter((key) => !(key in kept) && !isNestedChild(key, kept));
	}
	const isNestedChild = (key, kept) => Object.keys(kept).some((parent) => key.startsWith(`${parent}.`));

	// Throws for a create that could not succeed (missing required field / image). No side effects.
	function validateCreate(fields, { hasImage }) {
		for (const key of cfg.required || []) {
			if (isBlank((fields || {})[key])) throw new ValidationError(`${key} is required`);
		}
		if (cfg.imageRequired !== false && !hasImage) throw new ValidationError(`${cfg.label} image is required`);
	}

	async function create(ctx, { fields = {}, imageUrl, allocated } = {}) {
		let ids = allocated;
		try {
			validateCreate(fields, { hasImage: Boolean(imageUrl) });

			ids = ids || await allocate();
			const id = ids[idField];
			const assets = assetsFor(id);

			let data = sanitize(fields);
			data = cfg.prepareCreate ? cfg.prepareCreate({ data, ids, fields }) || data : data;

			const qr = await media.uploadQr(cfg.viewPath(id), assets.folder, assets.qrId);
			let doc;
			try {
				doc = await Model.create({
					...data, ...ids,
					[imageField]: imageUrl, [qrField]: qr.url,
					createdBy: userId(ctx), updatedBy: userId(ctx),
				});
			} catch (err) {
				await media.destroy([qr.assetId]);
				throw err;
			}
			await audit.record({ ctx, action: 'create', entity: cfg.key, entityNo: id });
			return doc;
		} catch (err) {
			if (ids) await release(ids); // nothing was saved, so hand the number back
			throw err;
		}
	}

	function buildUpdate(before, fields, no, mode) {
		const data = sanitize(fields);
		return cfg.prepareUpdate ? cfg.prepareUpdate({ data, existing: before, fields, id: no, mode }) || data : data;
	}

	// What an update WOULD change, without touching the database, Cloudinary or the audit log.
	async function planUpdate(no, { fields = {}, mode = 'patch' } = {}) {
		const existing = await findOrThrow(no);
		if (existing.isDeleted) throw new ConflictError(`${cfg.label} ${no} is deleted; restore it before editing`);
		const before = existing.toObject();
		const data = buildUpdate(before, fields, no, mode);
		return { existing, changes: audit.diff(before, data), fingerprint: fingerprint(existing) };
	}

	// mode 'form' = a full HTML form submit (unchecked boxes / removed rows mean "cleared");
	// mode 'patch' = only the supplied fields change (used by the MCP server).
	async function update(ctx, no, { fields = {}, imageUrl, mode = 'patch' } = {}) {
		const existing = await findOrThrow(no);
		if (existing.isDeleted) throw new ConflictError(`${cfg.label} ${no} is deleted; restore it before editing`);

		const before = existing.toObject();
		const assets = assetsFor(no);

		let data = buildUpdate(before, fields, no, mode);
		if (imageUrl) data[imageField] = imageUrl;
		data.updatedBy = userId(ctx);

		const qr = await media.uploadQr(cfg.viewPath(no), assets.folder, assets.qrId);
		data[qrField] = qr.url;

		const updated = await Model.findOneAndUpdate({ [idField]: no }, { $set: data }, { new: true });
		await audit.record({ ctx, action: 'update', entity: cfg.key, entityNo: no, changes: audit.diff(before, data) });
		return updated;
	}

	async function duplicate(ctx, no) {
		const source = await findOrThrow(no);
		if (source.isDeleted) throw new ConflictError(`${cfg.label} ${no} is deleted; restore it before duplicating`);

		const ids = await allocate();
		const id = ids[idField];
		const assets = assetsFor(id);
		const uploaded = [];

		try {
			let imageUrl = source[imageField];
			if (imageUrl) {
				const copy = await media.copyImage(imageUrl, assets.folder, assets.imageId, { format: cfg.copyFormat });
				uploaded.push(copy.assetId);
				imageUrl = copy.url;
			}
			const qr = await media.uploadQr(cfg.viewPath(id), assets.folder, assets.qrId);
			uploaded.push(qr.assetId);

			const overrides = cfg.duplicateOverrides ? cfg.duplicateOverrides(source, ids) : {};
			const doc = await Model.create(duplicateRecordData(source, {
				...overrides, ...ids,
				[imageField]: imageUrl, [qrField]: qr.url,
				isDeleted: false, createdBy: userId(ctx), updatedBy: userId(ctx),
			}));
			await audit.record({ ctx, action: 'duplicate', entity: cfg.key, entityNo: id, note: `copied from ${no}` });
			return doc;
		} catch (err) {
			await media.destroy(uploaded);
			throw err;
		}
	}

	// Soft delete only: the record and its Cloudinary assets stay until scripts/purge-deleted.js removes them.
	async function softDelete(ctx, no, { reason } = {}) {
		const doc = await Model.findOneAndUpdate(
			{ [idField]: no, isDeleted: { $ne: true } },
			{ $set: { isDeleted: true, deletedAt: new Date(), deletedBy: userId(ctx), deleteReason: reason, updatedBy: userId(ctx) } },
			{ new: true }
		);
		if (!doc) {
			await findOrThrow(no); // throws NotFound when the number does not exist at all
			return { changed: false, record: await Model.findOne({ [idField]: no }) }; // already deleted
		}
		await audit.record({ ctx, action: 'softDelete', entity: cfg.key, entityNo: no, note: reason });
		return { changed: true, record: doc };
	}

	async function restore(ctx, no) {
		const doc = await Model.findOneAndUpdate(
			{ [idField]: no, isDeleted: true },
			{ $set: { isDeleted: false, updatedBy: userId(ctx) }, $unset: { deletedAt: '', deletedBy: '', deleteReason: '' } },
			{ new: true }
		);
		if (!doc) {
			await findOrThrow(no);
			return { changed: false, record: await Model.findOne({ [idField]: no }) }; // was not deleted
		}
		await audit.record({ ctx, action: 'restore', entity: cfg.key, entityNo: no });
		return { changed: true, record: doc };
	}

	async function get(no, { includeDeleted = false } = {}) {
		const doc = await findOrThrow(no);
		if (doc.isDeleted && !includeDeleted) throw new NotFoundError(`${cfg.label} ${no} has been deleted`);
		return doc;
	}

	const list = ({ includeDeleted = true } = {}) =>
		Model.find(includeDeleted ? {} : { isDeleted: { $ne: true } }).sort({ createdAt: -1 });

	function searchFilter({ query, includeDeleted = false } = {}) {
		const filter = includeDeleted ? {} : { isDeleted: { $ne: true } };
		if (!isBlank(query)) {
			const rx = new RegExp(escapeRegex(String(query).trim()), 'i');
			filter.$or = cfg.searchFields.map((field) => ({ [field]: rx }));
		}
		return filter;
	}

	async function search({ query, includeDeleted = false, limit = 25, skip = 0 } = {}) {
		return Model.find(searchFilter({ query, includeDeleted })).sort({ createdAt: -1 }).skip(skip).limit(Math.min(Math.max(limit, 1), 100));
	}

	const count = (options) => Model.countDocuments(searchFilter(options));

	// Changes whenever any stored field changes; lets a confirmation prove the record is still as previewed.
	const fingerprint = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc.toObject())).digest('hex').slice(0, 24);

	return { cfg, allocate, release, create, update, planUpdate, duplicate, softDelete, restore, get, list, search, count, sanitize, allowedFields, rejectedKeys, validateCreate, fingerprint, assetsFor };
}

module.exports = { createRecordService, isBlank };
