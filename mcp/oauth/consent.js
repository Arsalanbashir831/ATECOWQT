// The page a supervisor sees when an AI assistant asks to connect. They must type their ATECO
// user id and password every time (a session cookie is never enough), so a tricked click on a
// malicious link cannot approve anything. Writes are a separate, unticked-by-default choice.
const express = require('express');
const bcrypt = require('bcryptjs');
const { rateLimit } = require('express-rate-limit');
const User = require('../../models/userModel');
const { OAuthClient, OAuthGrant } = require('../../models/oauthModel');
const { sha } = require('./provider');

const MAX_ATTEMPTS_PER_REQUEST = 5;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10); // so unknown users cost the same time as wrong passwords

const esc = (value) => String(value === undefined || value === null ? '' : value)
	.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function page({ title, body, status = 200 }) {
	return { status, html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;background:#f4f6f9;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#1d2733}
main{background:#fff;max-width:440px;width:100%;margin:16px;padding:28px;border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.08)}
h1{font-size:1.25rem;margin:0 0 4px}p{line-height:1.45}.muted{color:#5b6775;font-size:.9rem}
label{display:block;font-weight:600;margin:14px 0 4px}input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #b9c2cc;border-radius:8px;font-size:1rem}
.box{background:#f4f6f9;border-radius:8px;padding:12px;margin:14px 0}.warn{background:#fff4e5}
.row{display:flex;gap:10px;margin-top:20px}button{flex:1;padding:11px;border-radius:8px;border:0;font-size:1rem;cursor:pointer}
.ok{background:#0b5cad;color:#fff}.no{background:#e4e8ed}.err{color:#b3261e;font-weight:600}
</style></head><body><main>${body}</main></body></html>` };
}

function createConsentRouter({ provider, writesEnabled, loginLimit = 10 }) {
	const router = express.Router();
	router.use((req, res, next) => {
		res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'", 'Referrer-Policy': 'no-referrer' });
		next();
	});

	const failedLogins = loginLimit === false ? (req, res, next) => next() : rateLimit({ windowMs: 15 * 60 * 1000, limit: loginLimit, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false, message: 'Too many failed attempts. Try again in 15 minutes.' });

	async function load(requestId) {
		if (!requestId || typeof requestId !== 'string') return null;
		const pending = await OAuthGrant.findOne({ hash: sha(requestId), kind: 'pending', expiresAt: { $gt: new Date() } }).lean();
		if (!pending) return null;
		const client = await OAuthClient.findOne({ clientId: pending.clientId }).lean();
		return client ? { pending, client: client.data } : null;
	}

	const send = (res, { status, html }) => res.status(status).type('html').send(html);
	const expired = (res) => send(res, page({ status: 400, title: 'Link expired', body: '<h1>This sign-in link has expired</h1><p>Go back to the assistant and start the connection again.</p>' }));

	function form({ requestId, client, pending, error, userId }) {
		const host = (() => { try { return new URL(pending.redirectUri).host; } catch (e) { return ''; } })();
		return page({
			title: 'Connect an AI assistant', body: `
<h1>Connect to ATECO records</h1>
<p><strong>${esc(client.client_name)}</strong> wants to access the welder-qualification records as you.</p>
<div class="box muted">It will return to <strong>${esc(host)}</strong> after you approve. Only continue if you started this connection yourself.</div>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/oauth/consent" autocomplete="off">
<input type="hidden" name="request" value="${esc(requestId)}">
<label for="userId">ATECO user ID (supervisors only)</label><input id="userId" name="userId" type="text" value="${esc(userId)}" required autofocus>
<label for="password">Password</label><input id="password" name="password" type="password" required>
<div class="box"><strong>It will be able to</strong> search and read every record, run reports and checks, and read the audit log.</div>
${writesEnabled ? `<div class="box warn"><label style="margin:0;font-weight:600"><input type="checkbox" name="allowWrites" value="1"> Also allow changes</label>
<span class="muted">Create, edit, delete (recoverable) and restore records. Every change is shown to you as a preview first, limited per hour, and logged under your name. Leave unticked for read-only.</span></div>` : ''}
<div class="row"><button class="no" type="submit" name="decision" value="deny" formnovalidate>Cancel</button><button class="ok" type="submit" name="decision" value="allow">Approve</button></div>
</form><p class="muted">You can disconnect at any time from the assistant, or an administrator can sign you out everywhere.</p>`,
		});
	}

	router.get('/', async (req, res, next) => {
		try {
			const found = await load(req.query.request);
			if (!found) return expired(res);
			return send(res, form({ requestId: req.query.request, ...found }));
		} catch (err) { return next(err); }
	});

	router.post('/', express.urlencoded({ extended: false }), failedLogins, async (req, res, next) => {
		try {
			const { request, userId, password, decision, allowWrites } = req.body || {};
			const found = await load(request);
			if (!found) return expired(res);
			const { pending, client } = found;

			const back = (params) => {
				const url = new URL(pending.redirectUri);
				for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
				if (pending.state) url.searchParams.set('state', pending.state);
				return url.toString();
			};

			if (decision === 'deny') {
				await OAuthGrant.deleteOne({ _id: pending._id });
				return res.redirect(302, back({ error: 'access_denied', error_description: 'The user declined' }));
			}

			const user = typeof userId === 'string' && typeof password === 'string'
				? await User.findOne({ userId: userId.trim(), user_role: 'supervisor' }) : null;
			const valid = await bcrypt.compare(String(password || ''), user ? user.password : DUMMY_HASH);
			if (!user || !valid) {
				const updated = await OAuthGrant.findOneAndUpdate({ _id: pending._id }, { $inc: { attempts: 1 } }, { new: true });
				if (updated && updated.attempts >= MAX_ATTEMPTS_PER_REQUEST) {
					await OAuthGrant.deleteOne({ _id: pending._id });
					return expired(res);
				}
				res.status(401);
				return send(res, { ...form({ requestId: request, client, pending, userId: typeof userId === 'string' ? userId : '', error: 'User ID or password is incorrect, or this account is not a supervisor.' }), status: 401 });
			}

			// Approved: consume the pending request exactly once.
			const consumed = await OAuthGrant.findOneAndDelete({ _id: pending._id });
			if (!consumed) return expired(res);
			const scopes = ['mcp:read', ...(writesEnabled && allowWrites === '1' ? ['mcp:write'] : [])];
			const code = await provider.createCode({ pending, userId: user.userId, tv: user.tokenVersion || 0, scopes });
			return res.redirect(302, back({ code }));
		} catch (err) { return next(err); }
	});

	return router;
}

module.exports = { createConsentRouter, esc };
