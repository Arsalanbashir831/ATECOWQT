// Field Record Sheet reports. A report holds many welder rows (doc_details).
// "Deleting" a row archives it in deletedRows so it can be restored.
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

async function removeRow(ctx, docId, rowId) {
	const doc = await get(docId);
	const row = doc.doc_details.id(rowId);
	if (!row) throw new NotFoundError(`Row ${rowId} not found in report ${docId}`);

	doc.deletedRows.push({ ...row.toObject(), deletedAt: new Date(), deletedBy: userId(ctx) });
	doc.doc_details.pull({ _id: rowId });
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'softDelete', entity: 'report', entityNo: docId, note: `row ${rowId} (${row.welder_id})` });
	return doc;
}

async function restoreRow(ctx, docId, rowId) {
	const doc = await get(docId);
	const index = doc.deletedRows.findIndex((row) => String(row && row._id) === String(rowId));
	if (index < 0) throw new NotFoundError(`Archived row ${rowId} not found in report ${docId}`);

	const { deletedAt, deletedBy, ...row } = doc.deletedRows[index];
	doc.deletedRows.splice(index, 1);
	doc.markModified('deletedRows');
	doc.doc_details.push(row);
	doc.updatedBy = userId(ctx);
	await doc.save();
	await audit.record({ ctx, action: 'restore', entity: 'report', entityNo: docId, note: `row ${rowId}` });
	return doc;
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

module.exports = { create, get, updateFromForm, removeRow, restoreRow, list, search, count, FORM_COLUMNS };
