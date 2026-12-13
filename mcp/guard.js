// Safety rails for MCP write tools: single-use confirmation tokens and a per-session write budget.
//
// A confirmation token proves that a human-visible preview (dry run) of EXACTLY this request was
// produced for THIS supervisor, recently, and that the record has not changed since. It is an HMAC
// signed with a secret that exists only in this process, so tokens cannot be forged or reused after
// a restart. The model cannot skip the preview because it cannot mint a token.
const crypto = require('crypto');

class GuardError extends Error {
	constructor(message) { super(message); this.name = 'GuardError'; }
}

const TTL_MS = 5 * 60 * 1000;

// Stable JSON: object keys sorted, so the same request always hashes the same.
function canonical(value) {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object') {
		return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
	}
	return JSON.stringify(value === undefined ? null : value);
}

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function createConfirmations({ ttlMs = TTL_MS, now = Date.now, secret = crypto.randomBytes(32) } = {}) {
	const used = new Map(); // nonce -> expiry; a token works once
	const sign = (body) => crypto.createHmac('sha256', secret).update(body).digest('base64url');

	function sweep() {
		const t = now();
		for (const [nonce, exp] of used) if (exp < t) used.delete(nonce);
	}

	// `input` is the request WITHOUT dry_run / confirm_token.
	function issue({ actor, tool, input, fingerprint }) {
		const payload = { u: actor.userId, t: tool, h: sha256(canonical(input)), f: fingerprint || '', e: now() + ttlMs, n: crypto.randomBytes(8).toString('hex') };
		const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
		return { token: `${body}.${sign(body)}`, expiresAt: new Date(payload.e).toISOString(), ttlSeconds: Math.round(ttlMs / 1000) };
	}

	// Throws a GuardError with an actionable message. On success the token is spent.
	function consume({ actor, tool, input, fingerprint, token }) {
		sweep();
		const bad = new GuardError('Invalid confirmation token. Run the tool again with dry_run:true to get a new one.');
		if (typeof token !== 'string' || !token.includes('.')) throw bad;
		const [body, signature] = token.split('.');
		const expected = Buffer.from(sign(body));
		const given = Buffer.from(String(signature));
		if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) throw bad;

		let payload;
		try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (err) { throw bad; }

		if (payload.e < now()) throw new GuardError('The confirmation token has expired (they last 5 minutes). Preview again with dry_run:true.');
		if (used.has(payload.n)) throw new GuardError('This confirmation token was already used. Preview again with dry_run:true if you need to repeat the change.');
		if (payload.u !== actor.userId || payload.t !== tool) throw bad;
		if (payload.h !== sha256(canonical(input))) {
			throw new GuardError('The request differs from the one that was previewed. Send exactly the same arguments as the dry run, or preview again.');
		}
		if (payload.f !== (fingerprint || '')) {
			throw new GuardError('The record changed after the preview was made. Preview again with dry_run:true to see the current state.');
		}
		used.set(payload.n, payload.e);
	}

	return { issue, consume };
}

// Caps how much an AI session can change. In-memory: a new session (process) starts fresh.
function createWriteBudget({ maxWrites = 20, maxDeletes = 5, windowMs = 60 * 60 * 1000, now = Date.now } = {}) {
	const events = []; // { at, kind }
	const recent = () => {
		const cutoff = now() - windowMs;
		while (events.length && events[0].at < cutoff) events.shift();
		return events;
	};
	const used = (kind) => recent().filter((e) => (kind ? e.kind === kind : true)).length;

	return {
		limits: { maxWrites, maxDeletes, windowMinutes: Math.round(windowMs / 60000) },
		remaining: () => ({ writes: Math.max(0, maxWrites - used()), softDeletes: Math.max(0, maxDeletes - used('delete')) }),
		// kind: 'write' | 'delete' (a delete also counts as a write)
		check(kind) {
			if (used() >= maxWrites) throw new GuardError(`Write limit reached: ${maxWrites} applied changes per ${Math.round(windowMs / 60000)} minutes. Ask a supervisor to review what was changed (get_audit_log) and try again later.`);
			if (kind === 'delete' && used('delete') >= maxDeletes) throw new GuardError(`Delete limit reached: ${maxDeletes} deletions per ${Math.round(windowMs / 60000)} minutes. Deleting many records is a job for a person, not an assistant.`);
		},
		record(kind) { recent(); events.push({ at: now(), kind }); },
	};
}

const intFromEnv = (name, fallback) => {
	const n = Number.parseInt(process.env[name], 10);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
};

module.exports = { GuardError, createConfirmations, createWriteBudget, canonical, intFromEnv, TTL_MS };
