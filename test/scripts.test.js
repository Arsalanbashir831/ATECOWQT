const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('./helpers/db');
const svc = require('../services');
const migrate = require('../scripts/migrate-001');
const purge = require('../scripts/purge-deleted');
const Certificate = require('../models/certificateModel');
const Counter = require('../models/counterModel');
const AuditLog = require('../models/auditLogModel');

test.before(() => db.start());
test.after(() => db.stop());
test.beforeEach(() => db.reset());
const quiet = () => {};
const legacy = (n, extra = {}) => Certificate.collection.insertOne({ certificateNo: `certificate_${n}`, count: n, welderName: `W${n}`, ...extra });

test('migrate: dry run reports but changes nothing', async () => {
	await legacy(1500); await legacy(1203);
	const result = await migrate.run({ apply: false, log: quiet });
	assert.equal(result.ok, true);
	assert.equal(result.applied, false);
	assert.equal(await Certificate.countDocuments({ isDeleted: { $exists: false } }), 2);
	assert.equal(await Counter.countDocuments(), 0);
});

test('migrate --apply: backfills isDeleted, seeds counters from the highest number, is idempotent', async () => {
	await legacy(1500); await legacy(1203);
	const result = await migrate.run({ apply: true, log: quiet });
	assert.equal(result.applied, true);
	assert.equal(await Certificate.countDocuments({ isDeleted: false }), 2);
	assert.equal((await Counter.findById('certificates')).seq, 1500);
	assert.equal((await Counter.findById('cards')).seq, 999); // empty collection starts at 1000

	await migrate.run({ apply: true, log: quiet }); // second run changes nothing
	assert.equal((await Counter.findById('certificates')).seq, 1500);
	assert.equal((await svc.certificate.allocate()).count, 1501);
});

test('migrate --apply never moves a live counter backwards', async () => {
	await legacy(1010);
	await Counter.create({ _id: 'certificates', seq: 1400 });
	await migrate.run({ apply: true, log: quiet });
	assert.equal((await Counter.findById('certificates')).seq, 1400);
});

test('migrate: aborts without touching anything when duplicate numbers exist', async () => {
	await Certificate.collection.dropIndexes().catch(() => {}); // legacy DBs have no unique index
	await legacy(1100); await legacy(1100);
	const lines = [];
	const result = await migrate.run({ apply: true, log: (l) => lines.push(l) });
	assert.equal(result.ok, false);
	assert.equal(result.applied, false);
	assert.ok(lines.join('\n').includes('certificate_1100 (x2)'));
	assert.equal(await Certificate.countDocuments({ isDeleted: { $exists: false } }), 2);
	await Certificate.syncIndexes().catch(() => {}); // not needed by other tests: reset() clears data only
});

test('purge: only records deleted longer ago than the retention window, dry run first', async () => {
	const ctx = db.supervisor;
	const mk = (name) => svc.certificate.create(ctx, { fields: { clientName: 'C', welderName: name }, imageUrl: 'https://cdn.test/x.jpg' });
	const old = await mk('Old'); const recent = await mk('Recent'); const active = await mk('Active');
	await svc.certificate.softDelete(ctx, old.certificateNo);
	await svc.certificate.softDelete(ctx, recent.certificateNo);
	await Certificate.updateOne({ certificateNo: old.certificateNo }, { deletedAt: new Date(Date.now() - 120 * 86400000) });

	const dry = await purge.run({ days: 90, apply: false, log: quiet });
	assert.equal(dry.purged.length, 0);
	assert.equal(await Certificate.countDocuments(), 3);

	const real = await purge.run({ days: 90, apply: true, log: quiet });
	assert.deepEqual(real.purged, [{ entity: 'certificate', id: old.certificateNo }]);
	assert.equal(await Certificate.countDocuments(), 2);
	assert.ok(await Certificate.findOne({ certificateNo: recent.certificateNo }), 'recently deleted record kept');
	assert.ok(await Certificate.findOne({ certificateNo: active.certificateNo }), 'active record kept');
	assert.deepEqual(db.calls.destroyed.slice(-2), [`certificates/${old.certificateNo}/cert-${old.certificateNo}`, `certificates/${old.certificateNo}/cert-${old.certificateNo}-qr`]);
	assert.equal((await AuditLog.findOne({ action: 'purge' })).via, 'script');
});
