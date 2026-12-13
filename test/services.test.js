const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('./helpers/db');
const svc = require('../services');
const Certificate = require('../models/certificateModel');
const AuditLog = require('../models/auditLogModel');
const Report = require('../models/reportModel');

const ctx = db.supervisor;
const IMG = 'https://cdn.test/uploaded.jpg';

test.before(() => db.start());
test.after(() => db.stop());
test.beforeEach(() => db.reset());

const newCert = (extra = {}) => svc.certificate.create(ctx, { fields: { clientName: 'ACME', welderName: 'Ali', ...extra }, imageUrl: IMG });

// ------------------------------------------------------------------ numbering
test('numbering: 25 concurrent allocations are unique and consecutive from 1000', async () => {
	const results = await Promise.all(Array.from({ length: 25 }, () => svc.certificate.allocate()));
	const numbers = results.map((r) => r.count).sort((a, b) => a - b);
	assert.equal(new Set(numbers).size, 25);
	assert.equal(numbers[0], 1000);
	assert.equal(numbers[24], 1024);
});

test('numbering: continues after the highest existing count (seeded from legacy data)', async () => {
	await Certificate.create({ certificateNo: 'certificate_1500', count: 1500, welderName: 'old' });
	await Certificate.create({ certificateNo: 'certificate_1203', count: 1203, welderName: 'older' });
	const next = await svc.certificate.allocate();
	assert.equal(next.count, 1501);
	assert.equal(next.certificateNo, 'certificate_1501');
});

test('numbering: concurrent creates never produce duplicate certificate numbers', async () => {
	const docs = await Promise.all(Array.from({ length: 12 }, () => newCert()));
	assert.equal(new Set(docs.map((d) => d.certificateNo)).size, 12);
});

test('unique index rejects a duplicate certificate number', async () => {
	await Certificate.create({ certificateNo: 'certificate_9', welderName: 'a' });
	await assert.rejects(Certificate.create({ certificateNo: 'certificate_9', welderName: 'b' }), /E11000|duplicate key/);
});

// -------------------------------------------------------------------- create
test('create: strips system-managed fields posted by a client (mass assignment)', async () => {
	const doc = await newCert({ isDeleted: true, count: 1, qrLink: 'https://evil', profilePic: 'https://evil', createdBy: 'evil', certificateNo: 'hacked', deletedBy: 'x' });
	assert.equal(doc.isDeleted, false);
	assert.equal(doc.count, 1000);
	assert.equal(doc.certificateNo, 'certificate_1000');
	assert.equal(doc.profilePic, IMG);
	assert.match(doc.qrLink, /^https:\/\/cdn\.test\/certificates\/certificate_1000\//);
	assert.equal(doc.createdBy, 'sup1');
	assert.equal(doc.deletedBy, undefined);
});

test('create: applies defaults, builds attributes, writes an audit entry', async () => {
	const doc = await newCert({ attrKeys: ['Thickness', ' ', 'Pipe'], attrValues: ['5mm', 'x', '2in'], attrRanges: ['1-9'] });
	assert.equal(doc.certificateTitle, 'Welder / Welder operator performance Qualification Record');
	assert.equal(doc.welderId, 'w-1000');
	assert.equal(doc.tempCertificateNo, 'certificate_1000');
	assert.deepEqual(doc.attributes.map((a) => [a.key, a.value, a.range]), [['Thickness', '5mm', '1-9'], ['Pipe', '2in', '']]);
	const log = await AuditLog.findOne({ entity: 'certificate', entityNo: 'certificate_1000' });
	assert.equal(log.action, 'create');
	assert.equal(log.actorId, 'sup1');
});

test('create: requires names and an image, and burns no QR upload when invalid', async () => {
	await assert.rejects(svc.certificate.create(ctx, { fields: { welderName: 'x' }, imageUrl: IMG }), /clientName is required/);
	await assert.rejects(svc.certificate.create(ctx, { fields: { clientName: 'c', welderName: 'x' } }), /image is required/);
	assert.equal(db.calls.uploads.length, 0);
});

test('create: rolls back the uploaded QR when the database write fails', async () => {
	await Certificate.create({ certificateNo: 'certificate_2000', count: 2000, welderName: 'existing' });
	const allocated = { count: 2000, certificateNo: 'certificate_2000', welderId: 'w-2000' }; // collides
	await assert.rejects(svc.certificate.create(ctx, { fields: { clientName: 'c', welderName: 'w' }, imageUrl: IMG, allocated }), /duplicate key/);
	assert.deepEqual(db.calls.destroyed, ['certificates/certificate_2000/cert-certificate_2000-qr']);
});

// -------------------------------------------------------------------- update
test('update (patch): changes only supplied fields and records a field-level diff', async () => {
	const doc = await newCert({ virtualInspectorChecked: 'yes', radiographyChecked: 'yes' });
	const updated = await svc.certificate.update(ctx, doc.certificateNo, { fields: { welderName: 'Omar' } });
	assert.equal(updated.welderName, 'Omar');
	assert.equal(updated.virtualInspectorChecked, 'yes'); // untouched by a patch
	assert.equal(updated.count, 1000);
	const log = await AuditLog.findOne({ action: 'update' });
	assert.deepEqual(log.changes.welderName, { from: 'Ali', to: 'Omar' });
	assert.equal(log.changes.qrLink, undefined);
});

test('update (form): unchecked checkboxes clear, and protected fields stay protected', async () => {
	const doc = await newCert({ virtualInspectorChecked: 'yes' });
	const updated = await svc.certificate.update(ctx, doc.certificateNo, { mode: 'form', fields: { welderName: 'Ali', count: 5, isDeleted: true, certificateNo: 'other' } });
	assert.equal(updated.virtualInspectorChecked, '');
	assert.equal(updated.count, 1000);
	assert.equal(updated.isDeleted, false);
	assert.equal(updated.certificateNo, 'certificate_1000');
});

test('update: 404 for unknown numbers (before any upload) and 409 for deleted records', async () => {
	await assert.rejects(svc.certificate.update(ctx, 'certificate_404', { fields: {} }), (e) => e.status === 404);
	assert.equal(db.calls.uploads.length, 0);
	const doc = await newCert();
	await svc.certificate.softDelete(ctx, doc.certificateNo);
	await assert.rejects(svc.certificate.update(ctx, doc.certificateNo, { fields: { welderName: 'x' } }), (e) => e.status === 409);
});

// ----------------------------------------------------------------- duplicate
test('duplicate: new number, copied image, fresh active record, source untouched', async () => {
	const src = await newCert({ welderName: 'Source' });
	const copy = await svc.certificate.duplicate(ctx, src.certificateNo);
	assert.equal(copy.certificateNo, 'certificate_1001');
	assert.equal(copy.welderName, 'Source');
	assert.equal(copy.tempCertificateNo, 'certificate_1001');
	assert.equal(copy.isDeleted, false);
	assert.equal(db.calls.copies[0].folder, 'certificates/certificate_1001');
	assert.notEqual(String(copy._id), String(src._id));
	assert.equal((await Certificate.countDocuments()), 2);
});

test('duplicate: refuses a deleted source', async () => {
	const src = await newCert();
	await svc.certificate.softDelete(ctx, src.certificateNo);
	await assert.rejects(svc.certificate.duplicate(ctx, src.certificateNo), (e) => e.status === 409);
});

// ------------------------------------------------------- soft delete / restore
test('softDelete + restore: reversible, idempotent, audited, keeps the record', async () => {
	const doc = await newCert();
	const no = doc.certificateNo;
	const first = await svc.certificate.softDelete(ctx, no, { reason: 'duplicate entry' });
	assert.equal(first.changed, true);
	assert.equal(first.record.isDeleted, true);
	assert.equal(first.record.deletedBy, 'sup1');
	assert.equal(first.record.deleteReason, 'duplicate entry');
	assert.equal((await svc.certificate.softDelete(ctx, no)).changed, false); // second call is a no-op, NOT a hard delete
	assert.equal(await Certificate.countDocuments(), 1);
	assert.deepEqual(db.calls.destroyed, []); // nothing removed from Cloudinary

	const restored = await svc.certificate.restore(ctx, no);
	assert.equal(restored.changed, true);
	assert.equal(restored.record.isDeleted, false);
	assert.equal(restored.record.deletedAt, undefined);
	assert.equal((await svc.certificate.restore(ctx, no)).changed, false);
	assert.deepEqual((await AuditLog.find().sort({ _id: 1 })).map((l) => l.action), ['create', 'softDelete', 'restore']);
});

test('softDelete / restore: unknown number is a 404', async () => {
	await assert.rejects(svc.certificate.softDelete(ctx, 'certificate_1'), (e) => e.status === 404);
	await assert.rejects(svc.certificate.restore(ctx, 'certificate_1'), (e) => e.status === 404);
});

test('get / search hide deleted records unless asked, and treat user text as plain text', async () => {
	const a = await newCert({ welderName: 'Zed Active' });
	const b = await newCert({ welderName: 'Zed Gone' });
	await svc.certificate.softDelete(ctx, b.certificateNo);
	assert.deepEqual((await svc.certificate.search({ query: 'zed' })).map((d) => d.welderName), ['Zed Active']);
	assert.equal((await svc.certificate.search({ query: 'zed', includeDeleted: true })).length, 2);
	assert.equal((await svc.certificate.search({ query: '.*' })).length, 0); // regex metacharacters are escaped
	await assert.rejects(svc.certificate.get(b.certificateNo), (e) => e.status === 404);
	assert.equal((await svc.certificate.get(b.certificateNo, { includeDeleted: true })).isDeleted, true);
	assert.equal((await svc.certificate.get(a.certificateNo)).welderName, 'Zed Active');
});

test('legacy documents without an isDeleted field are treated as active', async () => {
	await Certificate.collection.insertOne({ certificateNo: 'certificate_77', count: 77, welderName: 'Legacy' });
	assert.equal((await svc.certificate.search({ query: 'legacy' })).length, 1);
	assert.equal((await svc.certificate.softDelete(ctx, 'certificate_77')).changed, true);
});

// --------------------------------------------------------------- other types
test('operator: manual operator id wins, otherwise W-<count>; certificate no is auto', async () => {
	const auto = await svc.operator.create(ctx, { fields: { operatorName: 'Op A', operatorId: '  ', certificateNo: 'x' }, imageUrl: IMG });
	assert.equal(auto.operatorNo, 'operator_1000');
	assert.equal(auto.operatorId, 'W-1000');
	assert.equal(auto.certificateNo, 'c-1000');
	const manual = await svc.operator.create(ctx, { fields: { operatorName: 'Op B', operatorId: ' W-ABC ' }, imageUrl: IMG });
	assert.equal(manual.operatorId, 'W-ABC');
});

test('operator update (form): removing every AWS row empties awsVariables; nested fields survive', async () => {
	const op = await svc.operator.create(ctx, { fields: { operatorName: 'Op', awsVariables: [{ label: 'a', actualValue: '1', rangeQualified: '2' }], visualExamination: { performed: true, results: 'ok' } }, imageUrl: IMG });
	assert.equal(op.awsVariables.length, 1);
	const updated = await svc.operator.update(ctx, op.operatorNo, { mode: 'form', fields: { operatorName: 'Op', visualExamination: { performed: true, results: 'good' } } });
	assert.equal(updated.awsVariables.length, 0);
	assert.equal(updated.visualExamination.results, 'good');
});

test('card: tempCardNo follows the table, duplicate rewrites the table card number', async () => {
	const card = await svc.card.create(ctx, { fields: { welder_name: 'W', tableData: JSON.stringify({ headers: ['k', 'v'], rows: [['Card No', 'MY-NO']] }) }, imageUrl: IMG });
	assert.equal(card.card_no, 'c-1000');
	assert.equal(card.tempCardNo, 'MY-NO');
	assert.equal(card.cardTitle, 'Welder Qualification Card');
	const copy = await svc.card.duplicate(ctx, card.card_no);
	assert.equal(copy.card_no, 'c-1001');
	assert.equal(copy.tableData.rows[0][1], 'c-1001');
	assert.equal((await svc.card.get('c-1000')).tableData.rows[0][1], 'MY-NO');
});

test('card update: blank table number falls back to the card number; patch keeps title', async () => {
	const card = await svc.card.create(ctx, { fields: { cardTitle: 'Custom', tableData: { rows: [['Card No', 'A']] } }, imageUrl: IMG });
	const a = await svc.card.update(ctx, card.card_no, { fields: { welder_name: 'New' } });
	assert.equal(a.cardTitle, 'Custom');
	assert.equal(a.tempCardNo, 'A');
	const b = await svc.card.update(ctx, card.card_no, { mode: 'form', fields: { tableData: JSON.stringify({ rows: [['Card No', '  ']] }) } });
	assert.equal(b.tempCardNo, 'c-1000');
	assert.equal(b.tableData.rows[0][1], 'c-1000');
});

test('aasia card: asc- numbering, temp number defaults, separate counter from cards', async () => {
	const c = await svc.card.create(ctx, { fields: {}, imageUrl: IMG });
	const a = await svc.aasiaCard.create(ctx, { fields: { welder_name: 'A', tableData: '{"rows":[["x","y"]]}' }, imageUrl: IMG });
	assert.equal(c.card_no, 'c-1000');
	assert.equal(a.card_no, 'asc-1000');
	assert.equal(a.temp_card_no, 'asc-1000');
	assert.deepEqual(a.tableData, { rows: [['x', 'y']] });
	const copy = await svc.aasiaCard.duplicate(ctx, a.card_no);
	assert.equal(copy.temp_card_no, 'asc-1001');
});

// -------------------------------------------------------------------- report
const row = (id, extra = {}) => ({ welder_id: id, welder_name: `Name ${id}`, iqama_no: '1', status: 'pass', contractor_details: 'ACME', witness_inspector: 'Wally', qc_supervisor: 'Quincy', ...extra });
const makeReport = () => svc.report.create(ctx, [row('W1'), row('W2'), { prep_by: 'Pat', client: 'Client', project_details: 'Proj', contract_details: 'Contract' }]);

test('report create: validates the payload shape and generates a unique doc id', async () => {
	await assert.rejects(svc.report.create(ctx, { not: 'an array' }), /at least one welder row/);
	await assert.rejects(svc.report.create(ctx, [{ prep_by: 'only meta' }]), /at least one welder row/);
	const r = await makeReport();
	assert.match(r.doc_id, /^\d+$/);
	assert.equal(r.doc_details.length, 2);
	assert.equal(r.prep_by, 'Pat');
});

test('report update: preserves fields that have no form input (was wiped before)', async () => {
	const r = await makeReport();
	const form = { welder_id: ['W1', 'W2'], welder_name: ['Renamed', 'Name W2'], status: ['fail', 'pass'], base_metal_p_number: ['P1', 'P8'], prep_by: 'Pat2' };
	const updated = await svc.report.updateFromForm(ctx, r.doc_id, form);
	assert.equal(updated.doc_details[0].welder_name, 'Renamed');
	assert.equal(updated.doc_details[0].status, 'fail');
	assert.equal(updated.doc_details[0].base_metal_p_no, 'P1');
	assert.equal(updated.doc_details[0].contractor_details, 'ACME');
	assert.equal(updated.doc_details[1].witness_inspector, 'Wally');
	assert.equal(updated.doc_details[1].qc_supervisor, 'Quincy');
	assert.equal(updated.prep_by, 'Pat2');
	assert.equal(updated.client, 'Client'); // not in the form body: untouched
});

test('report update: a single-row form (plain strings) no longer explodes into one row per character', async () => {
	const r = await svc.report.create(ctx, [row('WELD-1'), { prep_by: 'P' }]);
	const updated = await svc.report.updateFromForm(ctx, r.doc_id, { welder_id: 'WELD-1', welder_name: 'Only One', status: 'pass' });
	assert.equal(updated.doc_details.length, 1);
	assert.equal(updated.doc_details[0].welder_name, 'Only One');
	assert.equal(updated.doc_details[0].contractor_details, 'ACME');
});

test('report update: an edited welder id still keeps the row hidden fields (positional match)', async () => {
	const r = await makeReport();
	const updated = await svc.report.updateFromForm(ctx, r.doc_id, { welder_id: ['W1-CORRECTED', 'W2'], welder_name: ['a', 'b'] });
	assert.equal(updated.doc_details[0].welder_id, 'W1-CORRECTED');
	assert.equal(updated.doc_details[0].qc_supervisor, 'Quincy');
});

test('report rows: delete archives the exact row (by _id) and restore brings it back', async () => {
	const r = await makeReport();
	const target = r.doc_details[1];
	const after = await svc.report.removeRow(ctx, r.doc_id, target._id);
	assert.deepEqual(after.doc_details.map((x) => x.welder_id), ['W1']);
	assert.equal(after.deletedRows.length, 1);
	assert.equal(after.deletedRows[0].deletedBy, 'sup1');
	await assert.rejects(svc.report.removeRow(ctx, r.doc_id, target._id), (e) => e.status === 404);

	const restored = await svc.report.restoreRow(ctx, r.doc_id, target._id);
	assert.deepEqual(restored.doc_details.map((x) => x.welder_id).sort(), ['W1', 'W2']);
	assert.equal(restored.deletedRows.length, 0);
	assert.equal(restored.doc_details.find((x) => x.welder_id === 'W2').qc_supervisor, 'Quincy');
	assert.equal(await Report.countDocuments(), 1);
});

// --------------------------------------------------------- number give-back
test('a failed create gives its number back, so printed serials stay contiguous', async () => {
	await assert.rejects(svc.certificate.create(ctx, { fields: { welderName: 'no client' }, imageUrl: IMG }), /clientName is required/);
	await assert.rejects(svc.certificate.create(ctx, { fields: { clientName: 'c', welderName: 'w' } }), /image is required/);
	const ok = await newCert();
	assert.equal(ok.certificateNo, 'certificate_1000');
});

test('give-back is skipped when someone already took a later number (no duplicates, just a gap)', async () => {
	const first = await svc.certificate.allocate();   // 1000
	const second = await svc.certificate.allocate();  // 1001
	await svc.certificate.release(first);             // seq is 1001, not 1000: must NOT roll back
	const third = await svc.certificate.allocate();
	assert.deepEqual([first.count, second.count, third.count], [1000, 1001, 1002]);
	await svc.certificate.release(third);             // seq is still 1002: allowed
	assert.equal((await svc.certificate.allocate()).count, 1002);
});
