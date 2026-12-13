// Hosted MCP endpoint (Streamable HTTP) + the OAuth server in front of it. Mounted by app.js when
// MCP_HTTP_ENABLED=true. Meant for assistants that cannot run a local program, such as ChatGPT.
//
//   /.well-known/oauth-protected-resource/mcp, /.well-known/oauth-authorization-server  discovery
//   /register  /authorize  /token  /revoke                                              OAuth (SDK handlers)
//   /oauth/consent                                                                      supervisor sign-in + approval
//   POST /mcp                                                                           the MCP endpoint (Bearer token)
//
// Every request is stateless: a fresh MCP server is built per call, acting as the supervisor who
// approved the connection. The confirm-token and write-budget guards live in this process.
const express = require('express');
const { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } = require('@modelcontextprotocol/sdk/server/auth/router.js');
const { requireBearerAuth } = require('@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { createServer } = require('./server');
const { createConfirmations, createWriteBudget, intFromEnv } = require('./guard');
const { AuthError } = require('./auth');
const { createProvider, SCOPES } = require('./oauth/provider');
const { createConsentRouter } = require('./oauth/consent');

// rateLimits: false turns the OAuth endpoint limits off (tests only). loginLimit = failed sign-ins per 15 min per IP.
function createMcpHttp({ baseUrl, enableWrites = false, fetchImpl, confirmations = createConfirmations(), rateLimits, loginLimit } = {}) {
	const issuerUrl = new URL(baseUrl);
	if (issuerUrl.pathname !== '/' || issuerUrl.search) throw new Error('The public base URL must be an origin only (no path), e.g. https://your-app.onrender.com');
	const resourceUrl = new URL('/mcp', issuerUrl);
	const provider = createProvider({ resourceUrl });

	const router = express.Router();
	router.use(mcpAuthRouter({
		provider, issuerUrl, baseUrl: issuerUrl, resourceServerUrl: resourceUrl,
		scopesSupported: SCOPES, resourceName: 'ATECO WQT records',
		...(rateLimits === false ? {
			authorizationOptions: { rateLimit: false }, clientRegistrationOptions: { rateLimit: false },
			tokenOptions: { rateLimit: false }, revocationOptions: { rateLimit: false },
		} : {}),
	}));
	router.use('/oauth/consent', createConsentRouter({ provider, writesEnabled: enableWrites, loginLimit: rateLimits === false ? false : loginLimit }));

	const bearer = requireBearerAuth({
		verifier: provider, requiredScopes: ['mcp:read'], expectedResource: resourceUrl,
		resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceUrl),
	});

	const budgets = new Map(); // one write budget per supervisor, for the life of this process
	const budgetFor = (userId) => {
		if (!budgets.has(userId)) {
			budgets.set(userId, createWriteBudget({ maxWrites: intFromEnv('ATECO_MCP_MAX_WRITES_PER_HOUR', 20), maxDeletes: intFromEnv('ATECO_MCP_MAX_DELETES_PER_HOUR', 5) }));
		}
		return budgets.get(userId);
	};

	router.post('/mcp', express.json({ limit: '1mb' }), bearer, async (req, res) => {
		const info = req.auth;
		const canWrite = enableWrites && info.scopes.includes('mcp:write');
		const server = createServer({
			authenticate: async () => {
				const ctx = await provider.contextFor(info);
				if (!ctx) throw new AuthError('Your ATECO access was revoked. Reconnect the connector.');
				return ctx;
			},
			fetchImpl, enableWrites: canWrite, confirmations, budget: budgetFor(info.extra.userId),
		});
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
		res.on('close', () => { transport.close(); server.close(); });
		try {
			await server.connect(transport);
			await transport.handleRequest(req, res, req.body);
		} catch (err) {
			console.error('[mcp-http] request failed:', err);
			if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
		}
	});

	// Stateless server: no server-initiated streams and no sessions to end.
	const notAllowed = (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
	router.get('/mcp', notAllowed);
	router.delete('/mcp', notAllowed);

	return router;
}

module.exports = { createMcpHttp };
