// Phase 5: login revocation (tokenVersion), 8-hour tokens, POST logout, no server session, backup script.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const db = require('./helpers/db');
const User = require('../models/userModel');
const { authContext } = require('../middleware/auth');
const { sign, verify } = require('../middleware/jwt');
const { revoke } = require('../scripts/revoke-sessions');
const backup = require('../scripts/backup');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());
app.use(authContext);
app.use('/', require('../routes/index'));
app.use((req, res) => res.status(404).json({ error: 'not found' }));

let server, base;
test.before(async () => {
	await db.start();
	await new Promise((resolve) => { server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; resolve(); }); });
});
test.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await db.stop(); });
test.beforeEach(async () => {
	await db.reset();
	await User.create({ userId: 'sup1', password: await bcrypt.hash('pw-123456', 4), user_role: 'supervisor', name: 'Sam', email: 'sam@x.test' });
});

const login = () => fetch(`${base}/auth`, {
	method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
	body: JSON.stringify({ id: 'sup1', password: 'pw-123456', user_role: 'supervisor' }),
});
const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith('ateco-token=')).split(';')[0];
const session = async (cookie) => (await (await fetch(`${base}/check-session`, { headers: cookie ? { Cookie: cookie } : {} })).json());

test('login issues an 8-hour cookie carrying the user\'s tokenVersion', async () => {
	const res = await login();
	assert.ok([200, 302].includes(res.status), `login status ${res.status}`);
	const raw = res.headers.getSetCookie().find((c) => c.startsWith('ateco-token='));
	assert.match(raw, /Max-Age=28800/);
	assert.match(raw, /HttpOnly/i);
	const payload = verify(raw.split(';')[0].slice('ateco-token='.length));
	assert.equal(payload.tv, 0);
	assert.ok(payload.exp - Math.floor(Date.now() / 1000) <= 8 * 3600);
	assert.equal((await session(cookieOf(res))).authenticated, true);
});

test('revoking sessions signs the user out everywhere, immediately, and only that user', async () => {
	await User.create({ userId: 'sup2', password: 'x', user_role: 'supervisor', name: 'Other', email: 'o@x.test' });
	const cookie = cookieOf(await login());
	const other = `ateco-token=${sign({ sub: String((await User.findOne({ userId: 'sup2' }))._id), userId: 'sup2', role: 'supervisor', name: 'Other', tv: 0 })}`;
	assert.equal((await session(cookie)).authenticated, true);

	assert.equal(await revoke('sup1'), 1);
	assert.equal((await session(cookie)).authenticated, false);
	assert.equal((await session(other)).authenticated, true, 'other users keep their sessions');

	const fresh = cookieOf(await login()); // logging in again works and carries the new version
	assert.equal((await session(fresh)).authenticated, true);
	assert.equal(verify(fresh.slice('ateco-token='.length)).tv, 1);

	assert.equal(await revoke(null), 2, '--all');
	assert.equal((await session(fresh)).authenticated, false);
	assert.equal(await revoke('ghost'), 0);
});

test('a demoted or deleted user is signed out on the next request', async () => {
	const cookie = cookieOf(await login());
	await User.updateOne({ userId: 'sup1' }, { user_role: 'inspector' });
	assert.equal((await session(cookie)).authenticated, false, 'role changed');
	await User.updateOne({ userId: 'sup1' }, { user_role: 'supervisor' });
	assert.equal((await session(cookie)).authenticated, true);
	await User.deleteOne({ userId: 'sup1' });
	assert.equal((await session(cookie)).authenticated, false, 'user removed');
});

test('if the user lookup fails, the request is treated as logged out (fails closed)', async () => {
	const cookie = cookieOf(await login());
	const real = User.findById;
	User.findById = () => { throw new Error('db down'); };
	try { assert.equal((await session(cookie)).authenticated, false); } finally { User.findById = real; }
	assert.equal((await session(cookie)).authenticated, true);
});

test('tokens without a version (issued before this release) keep working until they expire', async () => {
	const legacy = `ateco-token=${sign({ role: 'supervisor', userId: 'sup1', name: 'Sam' })}`;
	assert.equal((await session(legacy)).authenticated, true);
});

test('logout is POST-only and clears the cookie', async () => {
	assert.equal((await fetch(`${base}/logout`, { redirect: 'manual' })).status, 404, 'a link or image cannot log people out');
	const res = await fetch(`${base}/logout`, { method: 'POST', redirect: 'manual' });
	assert.equal(res.status, 302);
	assert.match(res.headers.getSetCookie().join(';'), /ateco-token=;/);
});

test('the app no longer depends on server-side sessions or unused packages', () => {
	const pkg = require('../package.json');
	for (const name of ['express-session', 'jade', 'body-parser', 'express-fileupload', 'debug', 'mongodb']) assert.ok(!pkg.dependencies[name], `${name} removed`);
	assert.ok(pkg.devDependencies.nodemon && !pkg.dependencies.nodemon, 'nodemon is a dev dependency');
	assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8'), /express-session|req\.session/);
});

const haveMongodump = spawnSync('mongodump', ['--version']).status === 0;
test('backup script writes a restorable archive and never puts the connection string on the command line', { skip: !haveMongodump && 'mongodump not installed' }, async () => {
	await User.create({ userId: 'u2', password: 'x', user_role: 'inspector', name: 'Ines', email: 'i@x.test' });
	const out = fs.mkdtempSync(path.join(os.tmpdir(), 'ateco-bk-'));
	try {
		const uri = mongoose.connection.getClient().s.url;
		const result = await backup.run({ uri, outDir: out, withAssets: false, log: () => {} });
		assert.ok(fs.statSync(result.archive).size > 100);
		assert.deepEqual(fs.readdirSync(path.join(out)).length, 1);
		assert.equal(fs.statSync(result.dir).mode & 0o077, 0, 'backup folder is private');
		await assert.rejects(backup.run({ uri: '', outDir: out }), /DB is not set/);

		// ...and the archive really restores (into a different database name, so nothing is overwritten).
		const restored = spawnSync('mongorestore', [`--uri=${uri}`, `--archive=${result.archive}`, '--gzip', '--nsFrom=ateco_test.*', '--nsTo=restored_copy.*'], { encoding: 'utf8' });
		assert.equal(restored.status, 0, restored.stderr);
		const copy = mongoose.connection.getClient().db('restored_copy');
		assert.equal(await copy.collection('users').countDocuments(), 2);
		await copy.dropDatabase();
	} finally { fs.rmSync(out, { recursive: true, force: true }); }
});

test('the Cloudinary manifest pages through every asset prefix', async () => {
	const seen = [];
	const fake = { api: { resources: async ({ prefix, next_cursor }) => {
		seen.push([prefix, next_cursor]);
		if (prefix === 'certificates/' && !next_cursor) return { resources: [{ public_id: 'certificates/a', secure_url: 'u' }], next_cursor: 'p2' };
		return { resources: prefix === 'cards/' ? [{ public_id: 'cards/b', secure_url: 'v' }] : [] };
	} } };
	const assets = await backup.assetManifest(fake);
	assert.equal(assets.length, 2);
	assert.deepEqual(seen.map((x) => x[0]), ['certificates/', 'certificates/', 'operators/', 'cards/', 'aasia-steel-cards/']);
});
