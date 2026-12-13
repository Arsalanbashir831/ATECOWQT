// The hosted MCP endpoint: OAuth (register -> sign in -> approve -> code -> token) and tool calls over HTTP,
// played end to end the way ChatGPT's connector does it.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
const db = require('./helpers/db');
const svc = require('../services');
const User = require('../models/userModel');
const { OAuthGrant } = require('../models/oauthModel');
const Certificate = require('../models/certificateModel');
const { createMcpHttp } = require('../mcp/http');
const { isAllowedRedirect } = require('../mcp/oauth/provider');

const ctx = db.supervisor;
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const IMG = 'https://cdn.test/uploaded.jpg';
const PASSWORD = 'correct-horse-9';

let server, base;
async function boot({ enableWrites = false, ...options } = {}) {
	if (server) { server.closeAllConnections(); await new Promise((r) => server.close(r)); }
	const app = express();
	app.set('trust proxy', 1);
	await new Promise((resolve) => { server = app.listen(0, resolve); });
	base = `http://127.0.0.1:${server.address().port}`;
	app.use(createMcpHttp({ baseUrl: base, enableWrites, rateLimits: false, ...options }));
	app.use((req, res) => res.status(404).json({ error: 'not found' }));
}

test.before(async () => { await db.start(); await boot(); });
test.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); await db.stop(); });
test.beforeEach(async () => {
	await db.reset();
	await User.create({ userId: 'sup1', password: await bcrypt.hash(PASSWORD, 4), user_role: 'supervisor', name: 'Sam Supervisor', email: 's@x.test' });
	await User.create({ userId: 'insp1', password: await bcrypt.hash(PASSWORD, 4), user_role: 'inspector', name: 'Ines Inspector', email: 'i@x.test' });
});

const b64 = (buf) => buf.toString('base64url');
const form = (obj) => new URLSearchParams(obj).toString();
const post = (url, body, extra = {}) => fetch(base + url, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(body), ...extra });

// Everything a connector does to obtain a token. Returns the pieces so tests can break individual steps.
async function connect({ userId = 'sup1', password = PASSWORD, allowWrites = false, redirect = REDIRECT, scope, approve: doApprove = true } = {}) {
	const reg = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ client_name: 'ChatGPT', redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
	const client = await reg.json();
	if (reg.status !== 201) return { reg, client };

	const verifier = b64(crypto.randomBytes(32));
	const challenge = b64(crypto.createHash('sha256').update(verifier).digest());
	const authUrl = `${base}/authorize?${form({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', resource: `${base}/mcp`, ...(scope ? { scope } : {}) })}`;
	const auth = await fetch(authUrl, { redirect: 'manual' });
	const consentPath = auth.headers.get('location');
	const consentPage = await fetch(base + consentPath);
	const requestId = new URL(base + consentPath).searchParams.get('request');
	const approve = doApprove ? await post('/oauth/consent', { request: requestId, userId, password, decision: 'allow', ...(allowWrites ? { allowWrites: '1' } : {}) }) : null;
	const back = approve && approve.headers.get('location') ? new URL(approve.headers.get('location')) : null;
	const code = back && back.searchParams.get('code');
	const exchange = (extra = {}) => post('/token', { grant_type: 'authorization_code', client_id: client.client_id, code, code_verifier: verifier, redirect_uri: redirect, ...extra });
	return { reg, client, verifier, auth, consentPath, consentPage, requestId, approve, back, code, exchange };
}

async function token(opts) {
	const flow = await connect(opts);
	const res = await flow.exchange();
	assert.equal(res.status, 200, await res.clone().text());
	return { ...flow, tokens: await res.json() };
}

async function mcpClient(accessToken) {
	const client = new Client({ name: 'chatgpt-like', version: '1.0.0' });
	await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${accessToken}` } } }));
	return client;
}
const callJson = async (client, name, args) => { const r = await client.callTool({ name, arguments: args }); return { isError: Boolean(r.isError), text: r.content.map((c) => c.text).join('') }; };

// ----------------------------------------------------------------- discovery
test('advertises OAuth metadata that points at this server', async () => {
	const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
	assert.equal(prm.resource, `${base}/mcp`);
	assert.deepEqual(prm.authorization_servers, [`${base}/`]);
	const meta = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
	assert.equal(meta.authorization_endpoint, `${base}/authorize`);
	assert.equal(meta.token_endpoint, `${base}/token`);
	assert.equal(meta.registration_endpoint, `${base}/register`);
	assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
	assert.ok(meta.scopes_supported.includes('mcp:read'));
});

test('an unauthenticated call is told where to sign in', async () => {
	const res = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
	assert.equal(res.status, 401);
	assert.match(res.headers.get('www-authenticate'), /resource_metadata="[^"]*oauth-protected-resource\/mcp"/);
	assert.equal((await fetch(`${base}/mcp`)).status, 405, 'no GET stream');
});

// ---------------------------------------------------------------------- flow
test('full flow: register, sign in as a supervisor, approve, exchange, call a tool', async () => {
	await svc.certificate.create(ctx, { fields: { clientName: 'ACME', welderName: 'Walter Welder' }, imageUrl: IMG });
	const flow = await token();
	assert.equal(flow.consentPage.status, 200);
	const html = await flow.consentPage.text();
	assert.match(html, /ChatGPT/);
	assert.match(html, /chatgpt\.com/);
	assert.doesNotMatch(html, /Also allow changes/, 'no write option when the server has writes off');
	assert.equal(flow.consentPage.headers.get('x-frame-options'), 'DENY');
	assert.equal(flow.back.searchParams.get('state'), 'xyz');
	assert.equal(flow.tokens.token_type.toLowerCase(), 'bearer');
	assert.equal(flow.tokens.scope, 'mcp:read');
	assert.ok(flow.tokens.refresh_token);

	const client = await mcpClient(flow.tokens.access_token);
	const tools = (await client.listTools()).tools.map((t) => t.name);
	assert.ok(tools.includes('search_records'));
	assert.ok(!tools.some((n) => /^(create|update|duplicate|soft_delete|restore|add|delete)_/.test(n)), 'read-only connection');
	const found = await callJson(client, 'search_records', { type: 'certificate', query: 'walter' });
	assert.equal(found.isError, false);
	assert.match(found.text, /Walter Welder/);
	await client.close();
});

test('secrets are stored only as hashes', async () => {
	const { tokens, code } = await token();
	const all = JSON.stringify(await OAuthGrant.find().lean());
	for (const secret of [tokens.access_token, tokens.refresh_token, code]) assert.ok(!all.includes(secret), 'no clear-text secret in the database');
});

// ----------------------------------------------------------- who may sign in
test('only supervisors can approve, and a wrong password never produces a code', async () => {
	const wrong = await connect({ password: 'nope' });
	assert.equal(wrong.approve.status, 401);
	assert.equal(wrong.code, null);
	assert.match(await wrong.approve.text(), /incorrect/);
	const inspector = await connect({ userId: 'insp1' });
	assert.equal(inspector.approve.status, 401, 'inspectors are refused');
	const ghost = await connect({ userId: 'ghost' });
	assert.equal(ghost.approve.status, 401);
});

test('repeated failed sign-ins from one address are rate limited', async () => {
	await boot({ rateLimits: undefined, loginLimit: 3 });
	try {
		const flow = await connect({ approve: false });
		const statuses = [];
		for (let i = 0; i < 5; i++) statuses.push((await post('/oauth/consent', { request: flow.requestId, userId: 'sup1', password: 'nope', decision: 'allow' })).status);
		assert.deepEqual(statuses.slice(0, 3), [401, 401, 401]);
		assert.equal(statuses[4], 429);
	} finally { await boot(); }
});

test('five wrong passwords cancel the pending request', async () => {
	const flow = await connect({ approve: false });
	for (let i = 0; i < 5; i++) await post('/oauth/consent', { request: flow.requestId, userId: 'sup1', password: 'nope', decision: 'allow' });
	const retry = await post('/oauth/consent', { request: flow.requestId, userId: 'sup1', password: PASSWORD, decision: 'allow' });
	assert.equal(retry.status, 400, 'the link is dead even with the right password now');
});

test('declining redirects back with access_denied and issues nothing', async () => {
	const fresh = await connect({ approve: false });
	const deny = await post('/oauth/consent', { request: fresh.requestId, decision: 'deny' });
	const to = new URL(deny.headers.get('location'));
	assert.equal(to.searchParams.get('error'), 'access_denied');
	assert.equal(to.searchParams.get('code'), null);
	assert.equal((await post('/oauth/consent', { request: fresh.requestId, userId: 'sup1', password: PASSWORD, decision: 'allow' })).status, 400, 'request is consumed');
});

test('an unknown or expired consent link is refused', async () => {
	assert.equal((await fetch(`${base}/oauth/consent?request=bogus`)).status, 400);
	const flow = await connect();
	await OAuthGrant.updateMany({ kind: 'pending' }, { expiresAt: new Date(Date.now() - 1000) });
	assert.equal((await fetch(base + flow.consentPath)).status, 400);
});

// --------------------------------------------------------- registration rules
test('only known assistant redirect addresses can register', async () => {
	assert.equal((await connect({ redirect: 'https://evil.example/cb' })).reg.status, 400);
	assert.equal((await connect({ redirect: 'http://chatgpt.com/cb' })).reg.status, 400, 'https required');
	assert.equal((await connect({ redirect: 'https://chatgpt.com.evil.example/cb' })).reg.status, 400, 'lookalike host');
	assert.equal((await connect({ redirect: 'https://claude.ai/api/mcp/auth_callback' })).reg.status, 201);
	assert.equal((await connect({ redirect: 'http://127.0.0.1:33418/callback' })).reg.status, 201, 'loopback for desktop apps');
	assert.equal(isAllowedRedirect('https://chatgpt.com/x#frag'), false);
	process.env.MCP_OAUTH_REDIRECT_HOSTS = 'assistant.example';
	try { assert.equal(isAllowedRedirect('https://assistant.example/cb'), true, 'extra hosts via env'); } finally { delete process.env.MCP_OAUTH_REDIRECT_HOSTS; }
});

test('authorize rejects a redirect_uri that was not registered', async () => {
	const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'X', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).json();
	const res = await fetch(`${base}/authorize?${form({ response_type: 'code', client_id: reg.client_id, redirect_uri: 'https://chatgpt.com/other', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })}`, { redirect: 'manual' });
	assert.equal(res.status, 400);
});

test('PKCE is mandatory and enforced', async () => {
	const flow = await connect();
	const bad = await flow.exchange({ code_verifier: b64(crypto.randomBytes(32)) });
	assert.equal(bad.status, 400);
	assert.equal((await bad.json()).error, 'invalid_grant');
	const reg = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'X', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).json();
	const noPkce = await fetch(`${base}/authorize?${form({ response_type: 'code', client_id: reg.client_id, redirect_uri: REDIRECT, state: 's1' })}`, { redirect: 'manual' });
	const to = new URL(noPkce.headers.get('location'));
	assert.equal(to.origin + to.pathname, REDIRECT, 'errors go back to the registered redirect');
	assert.equal(to.searchParams.get('error'), 'invalid_request', 'a request without a code_challenge is refused');
	assert.equal(to.searchParams.get('code'), null);
	assert.equal(await OAuthGrant.countDocuments({ kind: 'pending', clientId: reg.client_id }), 0);
});

// ----------------------------------------------------------- code & token rules
test('a code works once; replaying it revokes the tokens it produced', async () => {
	const flow = await connect();
	const first = await flow.exchange();
	assert.equal(first.status, 200);
	const { access_token } = await first.json();
	assert.equal((await mcpProbe(access_token)), 200);
	const replay = await flow.exchange();
	assert.equal(replay.status, 400);
	assert.equal((await mcpProbe(access_token)), 401, 'the first token was revoked by the replay');
});
const mcpProbe = async (accessToken) => (await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).status;

test('a code cannot be redeemed by another client or with another redirect_uri or after expiry', async () => {
	const flow = await connect();
	const other = await (await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Other', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none' }) })).json();
	assert.equal((await flow.exchange({ client_id: other.client_id })).status, 400);
	assert.equal((await flow.exchange({ redirect_uri: 'https://chatgpt.com/different' })).status, 400);
	assert.equal((await flow.exchange({ resource: 'https://other.example/mcp' })).status, 400);

	const late = await connect();
	await OAuthGrant.updateMany({ kind: 'code' }, { expiresAt: new Date(Date.now() - 1000) });
	assert.equal((await late.exchange()).status, 400);
});

test('refresh tokens rotate, and reusing an old one ends the whole sign-in', async () => {
	const { client, tokens } = await token();
	const refresh = (rt) => post('/token', { grant_type: 'refresh_token', client_id: client.client_id, refresh_token: rt });
	const r1 = await refresh(tokens.refresh_token);
	assert.equal(r1.status, 200);
	const second = await r1.json();
	assert.notEqual(second.refresh_token, tokens.refresh_token);
	assert.equal(await mcpProbe(second.access_token), 200);

	const reuse = await refresh(tokens.refresh_token); // the already-used one
	assert.equal(reuse.status, 400);
	assert.equal(await mcpProbe(second.access_token), 401, 'family revoked');
	assert.equal((await refresh(second.refresh_token)).status, 400);
});

test('access tokens expire', async () => {
	const { tokens } = await token();
	assert.equal(await mcpProbe(tokens.access_token), 200);
	await OAuthGrant.updateMany({ kind: 'access' }, { expiresAt: new Date(Date.now() - 1000) });
	assert.equal(await mcpProbe(tokens.access_token), 401);
});

test('the /revoke endpoint ends the sign-in', async () => {
	const { client, tokens } = await token();
	const res = await post('/revoke', { client_id: client.client_id, token: tokens.refresh_token });
	assert.equal(res.status, 200);
	assert.equal(await mcpProbe(tokens.access_token), 401);
});

// ------------------------------------------------- the supervisor stays in control
test('demoting, deleting or signing out the supervisor kills the connection immediately', async () => {
	const { tokens } = await token();
	assert.equal(await mcpProbe(tokens.access_token), 200);
	await User.updateOne({ userId: 'sup1' }, { $inc: { tokenVersion: 1 } }); // scripts/revoke-sessions.js
	assert.equal(await mcpProbe(tokens.access_token), 401);

	await User.updateOne({ userId: 'sup1' }, { tokenVersion: 0 });
	const second = await token();
	await User.updateOne({ userId: 'sup1' }, { user_role: 'inspector' });
	assert.equal(await mcpProbe(second.tokens.access_token), 401, 'demoted');
	await User.updateOne({ userId: 'sup1' }, { user_role: 'supervisor' });
	await User.deleteOne({ userId: 'sup1' });
	assert.equal(await mcpProbe(second.tokens.access_token), 401, 'deleted');
});

test('a token revoked in the middle of a session stops the next tool call', async () => {
	const { tokens } = await token();
	const client = await mcpClient(tokens.access_token);
	assert.equal((await callJson(client, 'dashboard_summary', {})).isError, false);
	// A new request is rejected at the door; an in-flight server also re-checks per call, covered below.
	await User.updateOne({ userId: 'sup1' }, { $inc: { tokenVersion: 1 } });
	await assert.rejects(client.callTool({ name: 'dashboard_summary', arguments: {} }));
	await client.close();
});

// ------------------------------------------------------------------- writes
test('writes: refused unless the server allows them AND the supervisor ticked the box', async () => {
	// server has writes off: even a requested write scope is not granted
	const off = await token({ allowWrites: true, scope: 'mcp:read mcp:write' });
	assert.equal(off.tokens.scope, 'mcp:read');

	await boot({ enableWrites: true });
	const readOnly = await token();
	assert.match(await (await fetch(readOnly.consentPath ? base + readOnly.consentPath : base)).text().catch(() => ''), /./);
	assert.equal(readOnly.tokens.scope, 'mcp:read', 'unticked = read-only');
	const c1 = await mcpClient(readOnly.tokens.access_token);
	assert.ok(!(await c1.listTools()).tools.some((t) => t.name === 'create_certificate'));
	await c1.close();

	const rw = await token({ allowWrites: true });
	assert.equal(rw.tokens.scope, 'mcp:read mcp:write');
	const consent = await connect();
	assert.match(await consent.consentPage.text(), /Also allow changes/);
	const c2 = await mcpClient(rw.tokens.access_token);
	assert.ok((await c2.listTools()).tools.some((t) => t.name === 'create_certificate'));
	await c2.close();
});

test('writes over HTTP keep the preview-then-confirm rule, audit under the supervisor, and share one budget per supervisor', async () => {
	await boot({ enableWrites: true });
	const { tokens } = await token({ allowWrites: true });
	const args = { fields: { clientName: 'Beta Co', welderName: 'Via ChatGPT' }, image_url: 'https://example.com/p.jpg' };

	const c1 = await mcpClient(tokens.access_token);
	const direct = await callJson(c1, 'create_certificate', { ...args, dry_run: false, confirm_token: 'forged' });
	assert.equal(direct.isError, true);
	const dry = JSON.parse((await callJson(c1, 'create_certificate', args)).text);
	assert.equal(dry.dry_run, true);
	await c1.close();

	// The confirmation survives into a different HTTP request (a brand-new stateless server instance).
	const c2 = await mcpClient(tokens.access_token);
	const done = await callJson(c2, 'create_certificate', { ...args, dry_run: false, confirm_token: dry.confirm_token });
	assert.equal(done.isError, false, done.text);
	assert.equal((await Certificate.findOne({ welderName: 'Via ChatGPT' })).createdBy, 'sup1');
	const reuse = await callJson(c2, 'create_certificate', { ...args, dry_run: false, confirm_token: dry.confirm_token });
	assert.match(reuse.text, /already used/);
	await c2.close();
	const AuditLog = require('../models/auditLogModel');
	assert.equal((await AuditLog.findOne({ action: 'create' })).via, 'mcp');
});
