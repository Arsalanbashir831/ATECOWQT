// MCP write tools (Phase 4). Every tool follows the same two-step flow:
//   1. call with dry_run:true (the default) -> a preview of exactly what would change + a confirm_token
//   2. call again with identical arguments, dry_run:false and that token -> the change is applied
// One record per call. There is deliberately no hard delete, no bulk edit and no user management.
const { z } = require('zod');
const services = require('../services');
const media = require('../services/media');
const { ValidationError } = require('../services/errors');
const { summarizers } = require('./summaries');
const { inspectImage, uploadSource } = require('./images');

const NUMBERED = ['certificate', 'operator', 'card', 'aasiaCard'];
// Where each type stores the person's ID, used only to warn about probable duplicates.
const PERSON_ID_FIELD = { certificate: 'iqamaNo', operator: 'iqamaPassport', card: 'iqama_no', aasiaCard: 'iqama_no' };

const isBlank = (v) => v === undefined || v === null || String(v).trim() === '';

// Keep previews readable: long text and big tables are shortened (the audit log keeps the full values).
function shorten(value, max = 300) {
	if (value === undefined || value === null) return value;
	const text = typeof value === 'string' ? value : JSON.stringify(value);
	if (text.length <= max) return value;
	return `${text.slice(0, max)}… [${text.length} characters]`;
}
const shortChanges = (changes) => Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { from: shorten(v.from), to: shorten(v.to) }]));

const inputOf = ({ dry_run, confirm_token, ...rest }) => rest;

function registerWriteTools(server, { authenticate, safely, confirmations, budget }) {
	// kind: 'write' | 'delete'. plan() must have NO side effects; apply() does the work.
	function writeTool(name, config, { kind = 'write', plan, apply }) {
		server.registerTool(name, {
			title: config.title,
			description: `${config.description} Two steps: the first call (dry_run true, the default) only shows a preview and returns a confirm_token; apply by calling again with the same arguments, dry_run false and the token. Show the preview to the user and get their approval before applying.`,
			inputSchema: {
				...config.inputSchema,
				dry_run: z.boolean().default(true).describe('true (default) = preview only; false = apply, which needs confirm_token'),
				confirm_token: z.string().max(600).optional().describe('The token from the dry run of this exact request'),
			},
			annotations: { readOnlyHint: false, destructiveHint: Boolean(config.destructive), idempotentHint: Boolean(config.idempotent), openWorldHint: Boolean(config.openWorld), title: config.title },
		}, (args) => safely(name, async () => {
			const ctx = await authenticate();
			const input = inputOf(args || {});
			const planned = await plan(input, ctx);

			if (planned.noop) return { dry_run: args.dry_run !== false, applied: false, no_change: true, message: planned.noop };

			if (args.dry_run !== false) {
				const issued = confirmations.issue({ actor: ctx.actor, tool: name, input, fingerprint: planned.fingerprint });
				return {
					dry_run: true, applied: false,
					...planned.preview,
					warnings: planned.warnings && planned.warnings.length ? planned.warnings : undefined,
					confirm_token: issued.token, expires_at: issued.expiresAt,
					to_apply: `Show this preview to the user. If they approve, call ${name} again with the same arguments, dry_run:false and this confirm_token (valid ${issued.ttlSeconds / 60} minutes, single use).`,
					writes_remaining: budget.remaining(),
				};
			}

			if (!args.confirm_token) throw new ValidationError('confirm_token is required to apply. Call with dry_run:true first and show the preview to the user.');
			budget.check(kind);                       // refusing here must not burn the token
			confirmations.consume({ actor: ctx.actor, tool: name, input, fingerprint: planned.fingerprint, token: args.confirm_token });
			const result = await apply(input, ctx, planned);
			budget.record('write');
			if (kind === 'delete') budget.record('delete');
			return { dry_run: false, applied: true, ...result, writes_remaining: budget.remaining() };
		}));
	}

	const fieldsSchema = (what) => z.record(z.string(), z.unknown()).describe(`${what}. Use get_record on an existing record to see field names and formats.`);
	const imageSchema = {
		image_url: z.string().max(2000).optional().describe('https link to the photo (JPEG/PNG/WebP/GIF)'),
		image_path: z.string().max(1000).optional().describe('Absolute path of a photo file on this computer (max 5 MB)'),
	};

	// ------------------------------------------------------------------ create (one tool per type)
	function createTool(name, type, label, extra = {}) {
		const svc = services[type];
		writeTool(name, {
			title: `Create ${label}`,
			description: `Create a new ${label} with the next free number and a QR code. ${extra.note || ''} A photo is required.`.trim(),
			openWorld: true,
			inputSchema: { fields: fieldsSchema(`Field values for the new ${label}`), ...imageSchema },
		}, {
			async plan({ fields, image_url, image_path }) {
				const bad = svc.rejectedKeys(fields);
				if (bad.length) throw new ValidationError(`Unknown or protected fields: ${bad.join(', ')}. Allowed fields: ${svc.allowedFields().join(', ')}`);
				const image = inspectImage({ imageUrl: image_url, imagePath: image_path });
				svc.validateCreate(fields, { hasImage: Boolean(image) });

				const warnings = [];
				const idKey = PERSON_ID_FIELD[type];
				if (idKey && !isBlank(fields[idKey])) {
					const same = (await svc.search({ query: String(fields[idKey]), limit: 10 })).filter((d) => d[idKey] === String(fields[idKey]).trim());
					if (same.length) warnings.push(`${same.length} existing active ${label} record(s) already use ${idKey} "${fields[idKey]}": ${same.map((d) => d[svc.cfg.idField]).join(', ')}. Check this is not a duplicate.`);
				}
				return {
					preview: { action: `create ${label}`, will_create: Object.fromEntries(Object.entries(svc.sanitize(fields)).map(([k, v]) => [k, shorten(v, 200)])), image: image.description, note: 'The record number and QR code are assigned when the change is applied.' },
					warnings,
				};
			},
			async apply({ fields, image_url, image_path }, ctx) {
				const image = inspectImage({ imageUrl: image_url, imagePath: image_path });
				const allocated = await svc.allocate();
				const assets = svc.assetsFor(allocated[svc.cfg.idField]);
				let uploaded;
				try {
					uploaded = await media.uploadImage(uploadSource(image), assets.folder, assets.imageId);
				} catch (err) {
					await svc.release(allocated);
					throw err;
				}
				try {
					const doc = await svc.create(ctx, { fields, imageUrl: uploaded.url, allocated }); // releases the number itself on failure
					return { created: summarizers[type](doc), undo: `soft_delete_record with type "${type}" and no "${doc[svc.cfg.idField]}"` };
				} catch (err) {
					await media.destroy([uploaded.assetId]);
					throw err;
				}
			},
		});
	}

	createTool('create_certificate', 'certificate', 'certificate', { note: 'Required fields: clientName, welderName. Table-like attributes can be passed as attrKeys/attrValues/attrRanges arrays.' });
	createTool('create_operator', 'operator', 'operator record', { note: 'Required field: operatorName.' });
	createTool('create_card', 'card', 'welder card', { note: 'The card table goes in tableData: { rows: [[...], ...] } and its first row, second column is the card number.' });
	createTool('create_aasia_card', 'aasiaCard', 'Aasia Steel card');

	// ------------------------------------------------------------------------------ create_report
	const reportSvc = services.report;
	writeTool('create_report', {
		title: 'Create field report',
		description: 'Create a Field Record Sheet report: one or more welder rows plus report details. Every row needs welder_name and the report needs a client.',
		inputSchema: {
			rows: z.array(z.record(z.string(), z.unknown())).min(1).max(100).describe('Welder rows (welder_id, welder_name, iqama_no, welding_process, status ...)'),
			report: z.record(z.string(), z.unknown()).describe('Report details: client (required), prep_by, project_details, contract_details'),
		},
	}, {
		async plan({ rows, report }) {
			reportSvc.validateStrict(rows, report);
			return { preview: { action: 'create report', client: report.client, project_details: report.project_details, prep_by: report.prep_by, welder_rows: rows.length, welders: rows.slice(0, 10).map((r) => r.welder_name), note: 'The report id is assigned when the change is applied.' } };
		},
		async apply({ rows, report }, ctx) {
			const doc = await reportSvc.create(ctx, [...rows, report]);
			return { created: summarizers.report(doc) };
		},
	});

	// ---------------------------------------------------------------- report edits (one report per call)
	const reportNo = z.string().min(1).max(30).describe('Report id (doc_id), as shown by search_records / get_record');
	const rowId = z.string().min(1).max(40).describe('Row _id from get_record (doc_details[]._id)');
	const rowPreview = (row) => Object.fromEntries(Object.entries(row).filter(([k, v]) => k !== '_id' && v !== undefined && v !== '').map(([k, v]) => [k, shorten(v, 120)]));

	writeTool('update_report_details', {
		title: 'Update report details',
		description: 'Change report-level fields (client, project_details, prep_by, contract_details) on ONE report. Welder rows are not touched.',
		idempotent: true,
		inputSchema: { no: reportNo, patch: fieldsSchema('e.g. {"client":"New Client"}') },
	}, {
		async plan({ no, patch }) {
			const doc = await reportSvc.get(no);
			const changes = reportSvc.planDetails(doc, patch);
			if (Object.keys(changes).length === 0) return { noop: `Report ${no} already has these values; nothing to change.` };
			return { fingerprint: reportSvc.fingerprint(doc), preview: { action: `update report ${no}`, report: summarizers.report(doc), changes: shortChanges(changes) } };
		},
		async apply({ no, patch }, ctx) { return { updated: summarizers.report(await reportSvc.updateDetails(ctx, no, patch)) }; },
	});

	writeTool('update_report_row', {
		title: 'Update one welder row in a report',
		description: 'Change fields on ONE welder row of a report; the row\'s other fields are kept. Get the row_id from get_record.',
		idempotent: true,
		inputSchema: { no: reportNo, row_id: rowId, patch: fieldsSchema('Row fields to change, e.g. {"status":"pass"}') },
	}, {
		async plan({ no, row_id, patch }) {
			const doc = await reportSvc.get(no);
			const { row, changes } = reportSvc.planRow(doc, row_id, patch);
			if (Object.keys(changes).length === 0) return { noop: 'The row already has these values; nothing to change.' };
			return { fingerprint: reportSvc.fingerprint(doc), preview: { action: `update row ${row_id} of report ${no}`, welder: row.welder_name || row.welder_id, changes: shortChanges(changes) } };
		},
		async apply({ no, row_id, patch }, ctx) { return { updated: summarizers.report(await reportSvc.updateRow(ctx, no, row_id, patch)) }; },
	});

	writeTool('add_report_row', {
		title: 'Add a welder row to a report',
		description: 'Append ONE welder row to an existing report. welder_name is required.',
		inputSchema: { no: reportNo, row: z.record(z.string(), z.unknown()).describe('Row fields (welder_id, welder_name, iqama_no, welding_process, status ...)') },
	}, {
		async plan({ no, row }) {
			const doc = await reportSvc.get(no);
			reportSvc.validateStrict([row], { client: doc.client || 'x' });
			return { fingerprint: reportSvc.fingerprint(doc), preview: { action: `add a row to report ${no}`, report: summarizers.report(doc), new_row: rowPreview(row) } };
		},
		async apply({ no, row }, ctx) {
			const { doc, row: added } = await reportSvc.addRow(ctx, no, row);
			return { updated: summarizers.report(doc), row_id: String(added._id) };
		},
	});

	writeTool('delete_report_row', {
		title: 'Remove a welder row from a report (recoverable)',
		description: 'Remove ONE welder row from a report. The row is archived, not erased; restore_report_row brings it back. A reason of at least 5 characters is required (stored in the audit log).',
		destructive: true, idempotent: true,
		inputSchema: { no: reportNo, row_id: rowId, reason: z.string().trim().min(5).max(300).describe('Why the row is being removed') },
	}, {
		kind: 'delete',
		async plan({ no, row_id }) {
			const doc = await reportSvc.get(no);
			const row = doc.doc_details.id(row_id);
			if (!row) return { noop: `Row ${row_id} is not in report ${no} (already removed?).` };
			return { fingerprint: reportSvc.fingerprint(doc), preview: { action: `remove row ${row_id} from report ${no}`, row: rowPreview(row.toObject()), rows_left: doc.doc_details.length - 1, effect: 'The row disappears from the report and its printed/public view. It stays archived and can be restored.' } };
		},
		async apply({ no, row_id, reason }, ctx) {
			const doc = await reportSvc.removeRow(ctx, no, row_id, { reason });
			return { updated: summarizers.report(doc), undo: `restore_report_row with no "${no}" and row_id "${row_id}"` };
		},
	});

	writeTool('restore_report_row', {
		title: 'Restore a removed report row',
		description: 'Put back ONE archived welder row into its report.',
		idempotent: true,
		inputSchema: { no: reportNo, row_id: rowId },
	}, {
		async plan({ no, row_id }) {
			const doc = await reportSvc.get(no);
			const archived = (doc.deletedRows || []).find((r) => String(r && r._id) === String(row_id));
			if (!archived) return { noop: `No archived row ${row_id} in report ${no}.` };
			return { fingerprint: reportSvc.fingerprint(doc), preview: { action: `restore row ${row_id} in report ${no}`, row: rowPreview(archived), removedBy: archived.deletedBy } };
		},
		async apply({ no, row_id }, ctx) { return { updated: summarizers.report(await reportSvc.restoreRow(ctx, no, row_id)) }; },
	});

	// ----------------------------------------------------------------------- shared by record-level tools
	const typeSchema = z.enum(NUMBERED).describe('certificate, operator, card or aasiaCard (reports are not edited with this tool)');
	const noSchema = z.string().min(1).max(60).describe('Record number, e.g. certificate_1000, operator_1000, c-1000, asc-1000');

	async function loadAny(type, no) {
		const doc = await services[type].get(no, { includeDeleted: true });
		return doc;
	}

	// ---------------------------------------------------------------------------------- update_record
	writeTool('update_record', {
		title: 'Update a record',
		description: 'Change fields on ONE existing record (certificate, operator, card or Aasia Steel card). Only the fields in "patch" change; everything else is kept. Unknown or protected fields are rejected. The QR code is regenerated.',
		idempotent: true, openWorld: true,
		inputSchema: { type: typeSchema, no: noSchema, patch: fieldsSchema('Fields to change, e.g. {"welderName":"New Name"}') },
	}, {
		async plan({ type, no, patch }) {
			const svc = services[type];
			if (!patch || Object.keys(patch).length === 0) throw new ValidationError('patch is empty: nothing to change');
			const bad = svc.rejectedKeys(patch);
			if (bad.length) throw new ValidationError(`Unknown or protected fields: ${bad.join(', ')}. Allowed fields: ${svc.allowedFields().join(', ')}`);
			const { existing, changes, fingerprint } = await svc.planUpdate(no, { fields: patch, mode: 'patch' });
			if (Object.keys(changes).length === 0) return { noop: `${no} already has these values; nothing to change.` };
			return { fingerprint, preview: { action: `update ${type} ${no}`, record: summarizers[type](existing), changes: shortChanges(changes) } };
		},
		async apply({ type, no, patch }, ctx) {
			const doc = await services[type].update(ctx, no, { fields: patch, mode: 'patch' });
			return { updated: summarizers[type](doc) };
		},
	});

	// -------------------------------------------------------------------------------- duplicate_record
	writeTool('duplicate_record', {
		title: 'Duplicate a record',
		description: 'Make a copy of ONE record under the next free number, with its own copy of the photo and a new QR code. Useful as a starting point for a similar record.',
		openWorld: true,
		inputSchema: { type: typeSchema, no: noSchema },
	}, {
		async plan({ type, no }) {
			const svc = services[type];
			const source = await svc.get(no);
			return { fingerprint: svc.fingerprint(source), preview: { action: `duplicate ${type} ${no}`, source: summarizers[type](source), note: 'The copy gets the next free number, a copy of the photo and a new QR code when applied.' } };
		},
		async apply({ type, no }, ctx) {
			const doc = await services[type].duplicate(ctx, no);
			return { created: summarizers[type](doc), copiedFrom: no, undo: `soft_delete_record with type "${type}" and no "${doc[services[type].cfg.idField]}"` };
		},
	});

	// ------------------------------------------------------------------------------ soft_delete_record
	writeTool('soft_delete_record', {
		title: 'Delete a record (recoverable)',
		description: 'Mark ONE record as deleted. It is hidden from lists and its public QR page shows "record not found", but nothing is erased and restore_record brings it back. A reason of at least 5 characters is required and stored in the audit log.',
		destructive: true, idempotent: true,
		inputSchema: { type: typeSchema, no: noSchema, reason: z.string().trim().min(5).max(300).describe('Why this record is being deleted') },
	}, {
		kind: 'delete',
		async plan({ type, no }) {
			const svc = services[type];
			const doc = await loadAny(type, no);
			if (doc.isDeleted) return { noop: `${no} is already deleted.` };
			return { fingerprint: svc.fingerprint(doc), preview: { action: `delete ${type} ${no}`, record: summarizers[type](doc), effect: 'The record disappears from the dashboard and its public QR link stops working until it is restored. Nothing is permanently erased.' } };
		},
		async apply({ type, no, reason }, ctx) {
			const result = await services[type].softDelete(ctx, no, { reason });
			return { deleted: summarizers[type](result.record), undo: `restore_record with type "${type}" and no "${no}"` };
		},
	});

	// --------------------------------------------------------------------------------- restore_record
	writeTool('restore_record', {
		title: 'Restore a deleted record',
		description: 'Bring back ONE record that was deleted. Its public QR page works again.',
		idempotent: true,
		inputSchema: { type: typeSchema, no: noSchema },
	}, {
		async plan({ type, no }) {
			const svc = services[type];
			const doc = await loadAny(type, no);
			if (!doc.isDeleted) return { noop: `${no} is not deleted.` };
			return { fingerprint: svc.fingerprint(doc), preview: { action: `restore ${type} ${no}`, record: summarizers[type](doc), deletedBy: doc.deletedBy, deleteReason: doc.deleteReason } };
		},
		async apply({ type, no }, ctx) {
			const result = await services[type].restore(ctx, no);
			return { restored: summarizers[type](result.record) };
		},
	});
}

module.exports = { registerWriteTools, NUMBERED };
