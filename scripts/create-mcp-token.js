// Create or revoke the access token that lets an AI assistant act as a supervisor over MCP.
//
//   node scripts/create-mcp-token.js <userId>             # issue (replaces any previous token)
//   node scripts/create-mcp-token.js <userId> --revoke    # revoke
//
// The token is printed ONCE and only its hash is stored. Treat it like a password.
const mongoose = require('mongoose');
const { issueToken, revokeToken } = require('../mcp/auth');

if (require.main === module) {
	require('dotenv').config();
	const [userId, flag] = process.argv.slice(2);
	if (!process.env.DB) { console.error('DB env var is not set.'); process.exit(1); }
	if (!userId) { console.error('Usage: node scripts/create-mcp-token.js <userId> [--revoke]'); process.exit(1); }

	mongoose.connect(process.env.DB)
		.then(async () => {
			if (flag === '--revoke') {
				console.log((await revokeToken(userId)) ? `Revoked the MCP token for "${userId}".` : `No user "${userId}" found.`);
				return;
			}
			const { token, user } = await issueToken(userId);
			console.log(`MCP token for ${user.name} (${user.userId}). It will not be shown again:\n\n  ${token}\n`);
			console.log('Set in the MCP client config:\n  ATECO_MCP_USER_ID=' + user.userId + '\n  ATECO_MCP_TOKEN=<the token above>');
		})
		.catch((err) => { console.error(err.message); process.exitCode = 1; })
		.finally(() => mongoose.disconnect());
}
