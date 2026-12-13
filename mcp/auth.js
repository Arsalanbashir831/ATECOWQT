// Who is the AI acting as? A supervisor, proven by a long random token that a supervisor created.
// Only the SHA-256 of the token is stored. The token is re-checked on EVERY tool call, so
// revoking it (or demoting the user) stops access immediately, even for a running server.
const crypto = require('crypto');
const User = require('../models/userModel');

const TOKEN_PREFIX = 'ateco_mcp_';

class AuthError extends Error {
	constructor(message) { super(message); this.name = 'AuthError'; this.status = 401; }
}

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const generateToken = () => TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');

function safeEqual(a, b) {
	const x = Buffer.from(String(a)), y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

async function issueToken(userId) {
	const user = await User.findOne({ userId });
	if (!user) throw new Error(`No user with id "${userId}"`);
	if (user.user_role !== 'supervisor') throw new Error(`User "${userId}" is a ${user.user_role}; only supervisors can have an MCP token`);
	const token = generateToken();
	user.mcpTokenHash = hashToken(token);
	user.mcpTokenCreatedAt = new Date();
	await user.save();
	return { token, user: { userId: user.userId, name: user.name } };
}

async function revokeToken(userId) {
	const result = await User.updateOne({ userId }, { $unset: { mcpTokenHash: '', mcpTokenCreatedAt: '' } });
	return result.matchedCount === 1;
}

// Returns an async function that resolves the acting supervisor (or throws AuthError).
function createAuthenticator({ userId, token }) {
	return async function authenticate() {
		const denied = new AuthError('Authentication failed. Check ATECO_MCP_USER_ID and ATECO_MCP_TOKEN, or ask a supervisor for a new token.');
		if (!userId || !token) throw denied;
		const user = await User.findOne({ userId }).select('+mcpTokenHash');
		// Same error for every failure so the response never reveals which part was wrong.
		if (!user || !user.mcpTokenHash || !safeEqual(user.mcpTokenHash, hashToken(token))) throw denied;
		if (user.user_role !== 'supervisor') throw denied;
		return { actor: { userId: user.userId, name: user.name, role: user.user_role }, via: 'mcp' };
	};
}

module.exports = { AuthError, createAuthenticator, issueToken, revokeToken, hashToken, generateToken, TOKEN_PREFIX };
