// End-to-end through HTTP: real routers + real EJS views + in-memory MongoDB. Only Cloudinary is stubbed.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');
const cookieParser = require('cookie-parser');
const db = require('./helpers/db');
const { authContext } = require('../middleware/auth');
const { sign } = require('../middleware/jwt');
const AuditLog = require('../models/auditLogModel');
const Certificate = require('../models/certificateModel');
const Operator = require('../models/operatorModel');
const Card = require('../models/cardModel');
const AasiaSteelCard = require('../models/aasiaSteelCardModel');
const Report = require('../models/reportModel');

const IMG = 'https://cdn.test/uploaded.jpg';
// Stands in for multer-storage-cloudinary: a request "uploads a file" when it sends x-test-image.
const attach = (req, res, next) => { if (req.headers['x-test-image']) req.file = { path: IMG }; next(); };
const upload = Object.assign(attach, { single: () => attach });

const app = express();
app.set('views', path.join(__dirname, '..', 'views'));
app.set('view engine', 'ejs');
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
app.use((req, res, next) => { req.session = {}; next(); });
app.use(authContext);
app.use('/', require('../routes/index'));
app.use('/report', require('../routes/report'));
app.use('/certificate', require('../routes/certificate')(upload));
app.use('/card', require('../routes/card')(upload));
app.use('/operator', require('../routes/operator')(upload));
app.use('/aasia-steel-card', require('../routes/aasia-steel-card')(upload));
app.use((err, req, res, next) => { res.status(err.status || 500).type('text').send(`ERR ${err.status || 500}: ${err.message}`); });

let server, base;
test.before(async () => {
	await db.start();
	await new Promise((resolve) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.after(async () => {
	await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
	await db.stop();
});
test.beforeEach(() => db.reset());

const token = (role) => `ateco-token=${sign({ role, userId: `${role}1`, name: `${role} user`, email: `${role}@x.test` })}`;
const form = (data) => new URLSearchParams(data).toString();
async function call(method, url, { who, body, json, image = false, accept = 'text/html' } = {}) {
	const headers = { Accept: accept };
	if (who) headers.Cookie = token(who);
	if (image) headers['x-test-image'] = '1';
	let payload;
	if (json !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(json); }
	else if (body) { headers['Content-Type'] = 'application/x-www-form-urlencoded'; payload = form(body); }
	const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual', signal: AbortSignal.timeout(8000) });
	return { status: res.status, location: res.headers.get('location'), text: await res.text() };
}
const NOT_FOUND_PAGE = /Data Lost|dataLost|not found|No record/i;

// One lifecycle, four record types.
const TYPES = [
	{ name: 'certificate', base: '/certificate', model: Certificate, idField: 'certificateNo', first: 'certificate_1000',
		insert: { clientName: 'ACME Corp', welderName: 'Walter Welder' }, marker: 'Walter Welder', insertStatus: 302 },
	{ name: 'operator', base: '/operator', model: Operator, idField: 'operatorNo', first: 'operator_1000',
		insert: { operatorName: 'Olivia Operator' }, marker: 'Olivia Operator', insertStatus: 302 },
	{ name: 'card', base: '/card', model: Card, idField: 'card_no', first: 'c-1000',
		insert: { welder_name: 'Carla Card' }, marker: 'Carla Card', insertStatus: 200 },
	{ name: 'aasia card', base: '/aasia-steel-card', model: AasiaSteelCard, idField: 'card_no', first: 'asc-1000',
		insert: { welder_name: 'Aisha Aasia' }, marker: 'Aisha Aasia', insertStatus: 200 },
];

for (const t of TYPES) {
	test(`${t.name}: create → public view → delete (soft) → hidden from public → dashboard → restore`, async () => {
		// create (needs an uploaded image, and a supervisor)
		assert.equal((await call('POST', `${t.base}/insert`, { who: 'supervisor', body: t.insert })).status, 400, 'image is required');
		const created = await call('POST', `${t.base}/insert`, { who: 'supervisor', body: t.insert, image: true });
		assert.equal(created.status, t.insertStatus, created.text.slice(0, 200));
		const record = await t.model.findOne({ [t.idField]: t.first });
		assert.ok(record, 'record saved with the first number');
		assert.equal(record.createdBy, 'supervisor1');

		// public QR page
		const view = await call('GET', `${t.base}/view/${t.first}`);
		assert.equal(view.status, 200);
		assert.ok(view.text.includes(t.marker), 'public view shows the record');

		// delete is a soft delete and records who did it
		const del = await call('POST', `${t.base}/delete/${t.first}`, { who: 'supervisor' });
		assert.equal(del.status, 302);
		assert.equal(del.location, '/supervisor');
		const after = await t.model.findOne({ [t.idField]: t.first });
		assert.equal(after.isDeleted, true);
		assert.equal(after.deletedBy, 'supervisor1');

		// public can no longer see it, a supervisor still can
		assert.ok(!(await call('GET', `${t.base}/view/${t.first}`)).text.includes(t.marker), 'hidden from the public');
		assert.ok((await call('GET', `${t.base}/view/${t.first}`, { who: 'supervisor' })).text.includes(t.marker), 'supervisor can still view');

		// can't edit or duplicate a deleted record
		assert.equal((await call('GET', `${t.base}/edit/${t.first}`, { who: 'supervisor' })).status, 404);
		assert.equal((await call('POST', `${t.base}/duplicate/${t.first}`, { who: 'supervisor' })).status, 409);

		// the dashboard renders, flags the row as deleted and offers Restore
		const dash = await call('GET', '/supervisor', { who: 'supervisor' });
		assert.equal(dash.status, 200, dash.text.slice(0, 300));
		assert.ok(dash.text.includes(`${t.base}/restore/${t.first}`), 'restore button on dashboard');
		assert.ok(dash.text.includes('table-danger'));
		assert.ok(!dash.text.includes(`${t.base}/delete/${t.first}`), 'no delete button on a deleted row');

		// restore brings it back publicly
		const restore = await call('POST', `${t.base}/restore/${t.first}`, { who: 'supervisor' });
		assert.equal(restore.status, 302);
		assert.ok((await call('GET', `${t.base}/view/${t.first}`)).text.includes(t.marker));
		const dash2 = await call('GET', '/supervisor', { who: 'supervisor' });
		assert.ok(dash2.text.includes(`${t.base}/delete/${t.first}`), 'delete button is back');

		const actions = (await AuditLog.find({ entityNo: t.first }).sort({ _id: 1 })).map((l) => l.action);
		assert.deepEqual(actions, ['create', 'softDelete', 'restore']);
	});

	test(`${t.name}: edit, update and duplicate through the forms`, async () => {
		await call('POST', `${t.base}/insert`, { who: 'supervisor', body: t.insert, image: true });
		assert.equal((await call(t.name === 'card' || t.name === 'aasia card' ? 'GET' : 'POST', `${t.base}/edit/${t.first}`, { who: 'supervisor' })).status, 200);

		const field = Object.keys(t.insert)[Object.keys(t.insert).length - 1];
		const upd = await call('POST', `${t.base}/update/${t.first}`, { who: 'supervisor', body: { ...t.insert, [field]: 'Changed Name' } });
		assert.equal(upd.status, 302, upd.text.slice(0, 200));
		assert.equal((await t.model.findOne({ [t.idField]: t.first }))[field], 'Changed Name');

		const dup = await call('POST', `${t.base}/duplicate/${t.first}`, { who: 'supervisor' });
		assert.equal(dup.status, 302, dup.text.slice(0, 200));
		assert.ok(dup.location.startsWith(`${t.base}/edit/`));
		assert.equal(await t.model.countDocuments(), 2);
	});

	test(`${t.name}: mass assignment through the HTTP form is ignored`, async () => {
		await call('POST', `${t.base}/insert`, { who: 'supervisor', body: { ...t.insert, isDeleted: 'true', count: '1', createdBy: 'evil', deletedBy: 'evil' }, image: true });
		const record = await t.model.findOne({ [t.idField]: t.first });
		assert.equal(record.isDeleted, false);
		assert.equal(record.count, 1000);
		assert.equal(record.createdBy, 'supervisor1');
		assert.equal(record.deletedBy, undefined);
	});
}

test('certificate: attributes posted as parallel arrays are stored', async () => {
	await call('POST', '/certificate/insert', { who: 'supervisor', image: true, body: { clientName: 'C', welderName: 'W', 'attrKeys[0]': 'Thickness', 'attrKeys[1]': 'Pipe', 'attrValues[0]': '5', 'attrValues[1]': '2' } });
	const c = await Certificate.findOne();
	assert.deepEqual(c.attributes.map((a) => [a.key, a.value]), [['Thickness', '5'], ['Pipe', '2']]);
});

test('operator: AWS variable rows round-trip through the edit form', async () => {
	await call('POST', '/operator/insert', { who: 'supervisor', image: true, body: { operatorName: 'Op', 'awsVariables[0][label]': 'Weld', 'awsVariables[0][actualValue]': 'A', 'awsVariables[0][rangeQualified]': 'B' } });
	assert.equal((await Operator.findOne()).awsVariables.length, 1);
	await call('POST', '/operator/update/operator_1000', { who: 'supervisor', body: { operatorName: 'Op' } }); // all AWS rows removed
	assert.equal((await Operator.findOne()).awsVariables.length, 0);
	assert.equal((await call('GET', '/operator/view-aws/operator_1000')).status, 200);
	assert.ok((await call('GET', '/operator/list', { who: 'supervisor' })).text.includes('Op'));
});

// -------------------------------------------------------------------- reports
const rows = [
	{ welder_id: 'W1', welder_name: 'Rita', iqama_no: '1', status: 'pass', contractor_details: 'ACME', qc_supervisor: 'Quincy' },
	{ welder_id: 'W2', welder_name: 'Raj', iqama_no: '2', status: 'fail' },
	{ prep_by: 'Pat', client: 'Client', project_details: 'Proj', contract_details: 'Contract' },
];

test('report: inspector inserts, both roles see it; edit keeps hidden fields; row delete is reversible', async () => {
	const ins = await call('POST', '/report/insert', { who: 'inspector', json: rows });
	assert.equal(ins.status, 200);
	assert.equal(ins.text, '/inspector');
	const report = await Report.findOne();
	assert.equal(report.createdBy, 'inspector1');

	assert.ok((await call('GET', '/inspector', { who: 'inspector' })).text.includes('Rita'));
	const sup = await call('GET', '/supervisor', { who: 'supervisor' });
	assert.ok(sup.text.includes('Rita') && sup.text.includes(`/report/delete/${report.doc_id}/row/${report.doc_details[1]._id}`));

	assert.equal((await call('POST', `/report/edit/${report.doc_id}`, { who: 'inspector' })).status, 200);
	assert.equal((await call('POST', `/report/view/${report.doc_id}`, { who: 'supervisor' })).status, 200);

	// edit form posts urlencoded arrays; the hidden fields (contractor_details, qc_supervisor) must survive
	const upd = await call('POST', `/report/update/${report.doc_id}`, { who: 'inspector', body: { 'welder_id[0]': 'W1', 'welder_id[1]': 'W2', 'welder_name[0]': 'Rita B', 'welder_name[1]': 'Raj', 'status[0]': 'pass', 'status[1]': 'pass', prep_by: 'Pat' } });
	assert.equal(upd.status, 302);
	assert.equal(upd.location, '/inspector');
	const edited = await Report.findOne();
	assert.equal(edited.doc_details[0].welder_name, 'Rita B');
	assert.equal(edited.doc_details[0].contractor_details, 'ACME');
	assert.equal(edited.doc_details[0].qc_supervisor, 'Quincy');

	// delete one row by its _id (inspectors may), then a supervisor restores it
	const rowId = edited.doc_details[1]._id;
	const del = await call('POST', `/report/delete/${report.doc_id}/row/${rowId}`, { who: 'inspector' });
	assert.equal(del.status, 302);
	assert.equal((await Report.findOne()).doc_details.length, 1);
	assert.equal((await call('POST', `/report/restore/${report.doc_id}/row/${rowId}`, { who: 'inspector' })).status, 403);
	assert.equal((await call('POST', `/report/restore/${report.doc_id}/row/${rowId}`, { who: 'supervisor' })).status, 302);
	assert.equal((await Report.findOne()).doc_details.length, 2);
});

test('report: a bad insert payload is a 400 with a message, not a 500', async () => {
	const res = await call('POST', '/report/insert', { who: 'supervisor', json: { nope: true }, accept: 'application/json' });
	assert.equal(res.status, 400);
	assert.match(res.text, /at least one welder row/);
});

test('inspectors cannot touch certificates; anonymous users cannot delete anything', async () => {
	await call('POST', '/certificate/insert', { who: 'supervisor', body: { clientName: 'C', welderName: 'W' }, image: true });
	assert.equal((await call('POST', '/certificate/delete/certificate_1000', { who: 'inspector' })).status, 403);
	assert.equal((await call('POST', '/certificate/delete/certificate_1000')).status, 401);
	assert.equal((await Certificate.findOne()).isDeleted, false);
});

test('restore button on the public certificate page is supervisor-only', async () => {
	await call('POST', '/certificate/insert', { who: 'supervisor', body: { clientName: 'C', welderName: 'W' }, image: true });
	await call('POST', '/certificate/delete/certificate_1000', { who: 'supervisor' });
	const asSupervisor = await call('GET', '/certificate/view/certificate_1000', { who: 'supervisor' });
	assert.ok(asSupervisor.text.includes('/certificate/restore/certificate_1000'));
	const anon = await call('GET', '/certificate/view/certificate_1000');
	assert.ok(!anon.text.includes('/certificate/restore/'));
});
