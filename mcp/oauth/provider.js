// OAuth 2.1 authorization server for the hosted MCP endpoint (what ChatGPT's "connector" sign-in talks to).
// Authorization code + PKCE (S256 only), dynamic client registration restricted to known redirect hosts,
// rotating refresh tokens with replay detection, and tokens that die the moment the supervisor is
// demoted, deleted or signed out everywhere (tokenVersion). Only hashes of secrets are stored.
const crypto = require('crypto');
const User = require('../../models/userModel');
const { OAuthClient, OAuthGrant } = require('../../models/oauthModel');
const {
	InvalidGrantError, InvalidTokenError, InvalidClientMetadataError, InvalidScopeError, InvalidTargetError, ServerError,
} = require('@modelcontextprotocol/sdk/server/auth/errors.js');

const ACCESS_TTL = 60 * 60;            // seconds
const REFRESH_TTL = 30 * 24 * 60 * 60;
const CODE_TTL = 5 * 60;
const PENDING_TTL = 10 * 60;
const SCOPES = ['mcp:read', 'mcp:write'];

const sha = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');
const inSeconds = (s) => new Date(Date.now() + s * 1000);
const sameUrl = (a, b) => String(a).replace(/#.*$/, '').replace(/\/$/, '') === String(b).replace(/#.*$/, '').replace(/\/$/, '');

// Redirect URIs a client may register: https on a known assistant host, or a loopback address (native apps).
const DEFAULT_REDIRECT_HOSTS = ['chatgpt.com', 'chat.openai.com', 'platform.openai.com', 'claude.ai', 'claude.com'];
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function redirectHosts() {
	const extra = (process.env.MCP_OAUTH_REDIRECT_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
	return [...DEFAULT_REDIRECT_HOSTS, ...extra];
}

function isAllowedRedirect(uri) {
	let url;
	try { url = new URL(uri); } catch (err) { return false; }
	if (url.hash || url.username || url.password) return false;
	if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return true;
	if (url.protocol !== 'https:') return false;
	return redirectHosts().some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
}

// A user may hold a hosted token only while they are still a supervisor with the same tokenVersion.
async function activeSupervisor(userId, tv) {
	const user = await User.findOne({ userId }).select('userId name user_role tokenVersion').lean();
	if (!user || user.user_role !== 'supervisor' || (user.tokenVersion || 0) !== (tv || 0)) return null;
	return user;
}

function createProvider({ resourceUrl }) {
	const resource = String(resourceUrl);

	const clientsStore = {
		async getClient(clientId) {
			const row = await OAuthClient.findOneAndUpdate({ clientId: String(clientId) }, { $set: { lastUsedAt: new Date() } }).lean();
			return row ? row.data : undefined;
		},
		async registerClient(client) {
			const uris = client.redirect_uris || [];
			if (!uris.length) throw new InvalidClientMetadataError('redirect_uris is required');
			for (const uri of uris) {
				if (!isAllowedRedirect(String(uri))) throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri}. Allowed: https on ${redirectHosts().join(', ')}, or a loopback address.`);
			}
			const data = { ...client, client_name: String(client.client_name || 'Unnamed application').slice(0, 80) };
			await OAuthClient.create({ clientId: data.client_id, data });
			return data;
		},
	};

	async function issueTokens({ clientId, userId, scopes, tv, family }) {
		const access = secret(), refresh = secret();
		const base = { clientId, userId, scopes, tv, family, resource };
		await OAuthGrant.create([
			{ ...base, kind: 'access', hash: sha(access), expiresAt: inSeconds(ACCESS_TTL) },
			{ ...base, kind: 'refresh', hash: sha(refresh), expiresAt: inSeconds(REFRESH_TTL) },
		]);
		return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL, refresh_token: refresh, scope: scopes.join(' ') };
	}

	const revokeFamily = (family) => OAuthGrant.deleteMany({ family, kind: { $in: ['access', 'refresh'] } });

	return {
		clientsStore,
		resource,

		// Step 1: park the request and send the browser to our own sign-in/consent page.
		async authorize(client, params, res) {
			const id = secret();
			await OAuthGrant.create({
				kind: 'pending', hash: sha(id), clientId: client.client_id, scopes: params.scopes || [],
				redirectUri: params.redirectUri, state: params.state, codeChallenge: params.codeChallenge,
				resource: params.resource ? String(params.resource) : undefined, expiresAt: inSeconds(PENDING_TTL),
			});
			res.redirect(302, `/oauth/consent?request=${encodeURIComponent(id)}`);
		},

		async challengeForAuthorizationCode(client, code) {
			const grant = await OAuthGrant.findOne({ hash: sha(code), kind: 'code', clientId: client.client_id }).lean();
			if (grant && grant.usedAt) await revokeFamily(grant.family); // the SDK checks PKCE first, so a replayed code is caught here
			if (!grant || grant.usedAt || grant.expiresAt < new Date()) throw new InvalidGrantError('Invalid or expired authorization code');
			return grant.codeChallenge;
		},

		async exchangeAuthorizationCode(client, code, codeVerifier, redirectUri, requestedResource) {
			// Atomic: the first caller wins, so a code can never be redeemed twice.
			const grant = await OAuthGrant.findOneAndUpdate(
				{ hash: sha(code), kind: 'code', clientId: client.client_id, usedAt: null, expiresAt: { $gt: new Date() } },
				{ $set: { usedAt: new Date() } }
			).lean();
			if (!grant) {
				const replayed = await OAuthGrant.findOne({ hash: sha(code), kind: 'code', clientId: client.client_id }).lean();
				if (replayed && replayed.usedAt) await revokeFamily(replayed.family); // a code seen twice: kill what it produced
				throw new InvalidGrantError('Invalid or expired authorization code');
			}
			if (redirectUri !== grant.redirectUri) throw new InvalidGrantError('redirect_uri does not match the authorization request');
			if (requestedResource && !sameUrl(requestedResource, resource)) throw new InvalidTargetError('Unknown resource');
			if (!(await activeSupervisor(grant.userId, grant.tv))) throw new InvalidGrantError('The user is no longer allowed to use this connector');
			return issueTokens({ clientId: grant.clientId, userId: grant.userId, scopes: grant.scopes, tv: grant.tv, family: grant.family });
		},

		async exchangeRefreshToken(client, refreshToken, scopes, requestedResource) {
			const grant = await OAuthGrant.findOneAndUpdate(
				{ hash: sha(refreshToken), kind: 'refresh', clientId: client.client_id, usedAt: null, expiresAt: { $gt: new Date() } },
				{ $set: { usedAt: new Date() } }
			).lean();
			if (!grant) {
				const reused = await OAuthGrant.findOne({ hash: sha(refreshToken), kind: 'refresh', clientId: client.client_id }).lean();
				if (reused && reused.usedAt) await revokeFamily(reused.family); // stolen-token signal: end the whole session
				throw new InvalidGrantError('Invalid or expired refresh token');
			}
			if (requestedResource && !sameUrl(requestedResource, resource)) throw new InvalidTargetError('Unknown resource');
			const granted = scopes && scopes.length ? scopes : grant.scopes;
			if (!granted.every((s) => grant.scopes.includes(s))) throw new InvalidScopeError('Cannot widen the original scope');
			if (!(await activeSupervisor(grant.userId, grant.tv))) {
				await revokeFamily(grant.family);
				throw new InvalidGrantError('The user is no longer allowed to use this connector');
			}
			return issueTokens({ clientId: grant.clientId, userId: grant.userId, scopes: granted, tv: grant.tv, family: grant.family });
		},

		async verifyAccessToken(token) {
			const grant = await OAuthGrant.findOne({ hash: sha(token), kind: 'access' }).lean();
			if (!grant || grant.expiresAt < new Date()) throw new InvalidTokenError('Invalid or expired access token');
			const user = await activeSupervisor(grant.userId, grant.tv);
			if (!user) throw new InvalidTokenError('Invalid or expired access token');
			return {
				token, clientId: grant.clientId, scopes: grant.scopes, expiresAt: Math.floor(grant.expiresAt.getTime() / 1000),
				resource: new URL(resource), extra: { userId: user.userId, name: user.name, tv: grant.tv },
			};
		},

		async revokeToken(client, request) {
			const grant = await OAuthGrant.findOne({ hash: sha(request.token), kind: { $in: ['access', 'refresh'] }, clientId: client.client_id }).lean();
			if (grant) await revokeFamily(grant.family); // revoking either token ends the whole sign-in
		},

		// Used by the sign-in page once a supervisor has proven who they are.
		async createCode({ pending, userId, tv, scopes }) {
			const code = secret();
			await OAuthGrant.create({
				kind: 'code', hash: sha(code), clientId: pending.clientId, userId, scopes, tv,
				redirectUri: pending.redirectUri, codeChallenge: pending.codeChallenge, resource: pending.resource,
				family: crypto.randomUUID(), expiresAt: inSeconds(CODE_TTL),
			});
			return code;
		},

		// Re-checks the supervisor on every MCP tool call (same guarantee as the local stdio server).
		async contextFor(authInfo) {
			const user = await activeSupervisor(authInfo.extra.userId, authInfo.extra.tv);
			return user ? { actor: { userId: user.userId, name: user.name, role: 'supervisor' }, via: 'mcp' } : null;
		},
	};
}

module.exports = { createProvider, isAllowedRedirect, sha, activeSupervisor, SCOPES, PENDING_TTL, ServerError };
