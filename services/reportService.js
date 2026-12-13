// Field Record Sheet reports. A report holds many welder rows (doc_details).
// "Deleting" a row archives it in deletedRows so it can be restored.
const crypto = require('crypto');
const Report = require('../models/reportModel');
const audit = require('./audit');
const { ValidationError, NotFoundError } = require('./errors');

const toArray = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);
const userId = (ctx) => (ctx && ctx.actor && (ctx.actor.userId || ctx.actor.name)) || 'unknown';
const TOP_LEVEL = ['prep_by', 'project_details', 'contract_details', 'client'];

// Edit-form input name -> schema field name. Everything else on a row (contractor_details,
// witness_inspector, qc_supervisor...) has no input on the form and must be preserved, not wiped.
const FORM_COLUMNS = {
	welder_id: 'welder_id', welder_name: 'welder_name', iqama_no: 'iqama_no', test_coupon_id: 'test_coupon_id',
	date_of_inspection: 'date_of_inspection', welding_process: 'welding_process', type_of_welding: 'type_of_welding',
	backing: 'backing', typeof_weld: 'typeof_weld', thickness: 'thickness', product_type: 'product_type',
	diameter_of_pipe: 'diameter_of_pipe', base_metal_p_number: 'base_metal_p_no', sfa: 'sfa', s: 's',
	gtaw_paw: 'gtaw_paw', deposit_thickness: 'deposit_thickness', welding_position: 'welding_position',
	vertical_progression: 'vertical_progression', ofw: 'ofw', inert_gas: 'inert_gas', transfer_mode: 'transfer_mode',
	type_polarity: 'type_polarity', voltage: 'voltage', current: 'current', travel_speed: 'travel_speed',
	interpass_temperature: 'interpass_temperature', pre_heat: 'pre_heat', post_weld: 'post_weld', status: 'status',
};

async function uniqueDocId() {
	for (let attempt = 0; attempt < 20; attempt++) {
		const candidate = String(Math.floor(Math.random() * 100000000) + 1);
		if (!(await Report.exists({ doc_id: candidate }))) return candidate;
	}
	throw new Error('Could not generate a unique report id');
}

// The insert form posts JSON: an array of welder rows followed by one object with the report-level fields.
async function create(ctx, payload) {
	if (!Array.isArray(payload) || payload.length < 2) {
		throw new ValidationError('Expected at least one welder row followed by the report details');
	}
	const meta = payload[payload.length - 1] || {};
	const rows = payload.slice(0, -1).map((row) => {
		const { _id, ...rest } = row || {};
		return rest;
	});

	const doc_id = await uniqueDocId();
	const doc = await Report.create({
		doc_details: rows, doc_id,
		prep_by: meta.prep_by, project_details: meta.project_details, client: meta.client, contract_details: meta.contract_details,
		createdBy: userId(ctx), updatedBy: userId(ctx),
	});
	await audit.record({ ctx, action: 'create', entity: 'report', entityNo: doc_id, changes: { rows: rows.length } });
	return doc;
}

// Strict check used by the MCP tool (the web form keeps its lenient behaviour): unknown row
// fields are rejected rather than silently dropped, and every row needs a welder name.
const ROW_FIELDS = () => Object.keys(Report.schema.path('doc_details').schema.paths).filter((k) => !['_id', '__v'].includes(k)).sort();
const META_FIELDS = ['prep_by', 'project_details', 'client', 'contract_details'];

function validateStrict(rows, meta) {
	if (!Array.isArray(rows) || rows.length === 0) throw new ValidationError('A report needs at least one welder row');
	if (rows.length > 100) throw new ValidationError('A report is limited to 100 welder rows per call');
	const allowed = new Set(ROW_FIELDS());
	rows.forEach((row, i) => {
		if (!row || typeof row !== 'object' || Array.isArray(row)) throw new ValidationError(`Row ${i + 1} must be an object`);
		const unknown = Object.keys(row).filter((key) => !allowed.has(key));
		if (unknown.length) throw new ValidationError(`Row ${i + 1} has unknown fields: ${unknown.join(', ')}. Allowed row fields: ${[...allowed].join(', ')}`);
		if (!row.welder_name || String(row.welder_name).trim() === '') throw new ValidationError(`Row ${i + 1}: welder_name is required`);
	});
	const unknownMeta = Object.keys(meta || {}).filter((key) => !META_FIELDS.includes(key));
	if (unknownMeta.length) throw new ValidationError(`Unknown report fields: ${unknownMeta.join(', ')}. Allowed: ${META_FIELDS.join(', ')}`);
	if (!meta || !meta.client || String(meta.client).trim() === '') throw new ValidationError('client is required');
}

async function get(docId) {
	const doc = await Report.findOne({ doc_id: docId });
	if (!doc) throw new NotFoundError(`Report ${docId} not found`);
	return doc;
}

// Edit form: parallel arrays, one entry per row. A single row arrives as a plain string, not an array.
async function updateFromForm(ctx, docId, body = {}) {
	const doc = await get(docId);
	const original = doc.doc_details.map((row) => row.toObject());
	const columns = Object.fromEntries(Object.keys(FORM_COLUMNS).map((name) => [name, toArray(body[name])]));
	const count = columns.welder_id.length;
	if (count === 0) throw new ValidationError('A report needs at least one welder row');

	const free = new Set(original.keys());
	const takeMatch = (i) => {
		// Prefer the row with the same welder id; otherwise the row that was at this position.
		const byId = original.findIndex((row, idx) => free.has(idx) && row.welder_id === columns.welder_id[i]);
		const pick = byId >= 0 ? byId : (free.has(i) ? i : -1);
		if (pick >= 0) free.delete(pick);
		return pick >= 0 ? original[pick] : {};
	};

	const rows = [];
	for (let i = 0; i < count; i++) {
		const row = { ...takeMatch(i) };
		for (const [formName, field] of Object.entries(FORM_COLUMNS)) {
			if (columns[formName][i] !== undefined) row[field] = columns[formName][i];
		}
		rows.push(row);
	}

	const changes = { rows: { from: original.length, to: rows.length } };
	for (const key of TOP_LEVEL) {
		if (body[key] !== undefined && body[key] !== doc[key]) {
			changes[key] = { from: doc[key], to: body[key] };
			doc[key] = body[key];
		}
	}
	doc.doc_details = rows;
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'update', entity: 'report', entityNo: docId, changes });
	return doc;
}

async function removeRow(ctx, docId, rowId, { reason } = {}) {
	const doc = await get(docId);
	const row = doc.doc_details.id(rowId);
	if (!row) throw new NotFoundError(`Row ${rowId} not found in report ${docId}`);

	doc.deletedRows.push({ ...row.toObject(), deletedAt: new Date(), deletedBy: userId(ctx), deleteReason: reason });
	doc.doc_details.pull({ _id: rowId });
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'softDelete', entity: 'report', entityNo: docId, note: `row ${rowId} (${row.welder_id})${reason ? `: ${reason}` : ''}` });
	return doc;
}

async function restoreRow(ctx, docId, rowId) {
	const doc = await get(docId);
	const index = doc.deletedRows.findIndex((row) => String(row && row._id) === String(rowId));
	if (index < 0) throw new NotFoundError(`Archived row ${rowId} not found in report ${docId}`);

	const { deletedAt, deletedBy, deleteReason, ...row } = doc.deletedRows[index];
	doc.deletedRows.splice(index, 1);
	doc.markModified('deletedRows');
	doc.doc_details.push(row);
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'restore', entity: 'report', entityNo: docId, note: `row ${rowId}` });
	return doc;
}

// ---- targeted edits (used by the MCP tools): merge into the existing data, never rebuild it.
const fingerprint = (doc) => crypto.createHash('sha256').update(JSON.stringify(doc.toObject())).digest('hex').slice(0, 24);

function checkKeys(patch, allowed, label) {
	if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).length === 0) throw new ValidationError(`${label}: nothing to change`);
	const unknown = Object.keys(patch).filter((key) => !allowed.includes(key));
	if (unknown.length) throw new ValidationError(`Unknown or protected fields: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`);
	for (const [key, value] of Object.entries(patch)) {
		if (value !== null && typeof value === 'object') throw new ValidationError(`${key} must be text`);
	}
}

const textPatch = (patch) => Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === null ? '' : String(v)]));

function planDetails(doc, patch) {
	checkKeys(patch, META_FIELDS, 'patch');
	const next = textPatch(patch);
	if ('client' in next && next.client.trim() === '') throw new ValidationError('client cannot be blank');
	return audit.diff(doc.toObject(), next);
}

async function updateDetails(ctx, docId, patch) {
	const doc = await get(docId);
	const changes = planDetails(doc, patch);
	doc.set(textPatch(patch));
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'update', entity: 'report', entityNo: docId, changes });
	return doc;
}

function planRow(doc, rowId, patch) {
	const row = doc.doc_details.id(rowId);
	if (!row) throw new NotFoundError(`Row ${rowId} not found in report ${doc.doc_id}`);
	checkKeys(patch, ROW_FIELDS().filter((k) => k !== 'serial_no'), 'patch');
	const next = textPatch(patch);
	if ('welder_name' in next && next.welder_name.trim() === '') throw new ValidationError('welder_name cannot be blank');
	return { row, changes: audit.diff(row.toObject(), next) };
}

async function updateRow(ctx, docId, rowId, patch) {
	const doc = await get(docId);
	const { row, changes } = planRow(doc, rowId, patch);
	row.set(textPatch(patch));
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'update', entity: 'report', entityNo: docId, changes, note: `row ${rowId} (${row.welder_id || row.welder_name})` });
	return doc;
}

async function addRow(ctx, docId, row) {
	const doc = await get(docId);
	validateStrict([row], { client: doc.client || 'x' });
	if (doc.doc_details.length >= 100) throw new ValidationError('A report is limited to 100 welder rows');
	doc.doc_details.push(row);
	doc.updatedBy = userId(ctx);
	await doc.save();
	const added = doc.doc_details[doc.doc_details.length - 1];
	await audit.record({ ctx, action: 'update', entity: 'report', entityNo: docId, changes: { rowAdded: row.welder_name }, note: `row ${added._id}` });
	return { doc, row: added };
}

const list = () => Report.find().sort({ createdAt: -1 });

const SEARCH_FIELDS = ['doc_id', 'client', 'project_details', 'prep_by', 'contract_details',
	'doc_details.welder_name', 'doc_details.welder_id', 'doc_details.iqama_no'];

function searchFilter({ query } = {}) {
	if (query === undefined || query === null || String(query).trim() === '') return {};
	const rx = new RegExp(String(query).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
	return { $or: SEARCH_FIELDS.map((field) => ({ [field]: rx })) };
}

async function search({ query, limit = 25, skip = 0 } = {}) {
	return Report.find(searchFilter({ query })).sort({ createdAt: -1 }).skip(skip).limit(Math.min(Math.max(limit, 1), 100));
}

const count = (options) => Report.countDocuments(searchFilter(options));

module.exports = { fingerprint, planDetails, updateDetails, planRow, updateRow, addRow, create, validateStrict, ROW_FIELDS, META_FIELDS, get, updateFromForm, removeRow, restoreRow, list, search, count, FORM_COLUMNS };
