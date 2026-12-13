#!/usr/bin/env node
// stdio entry point. The MCP protocol owns stdout: ALL logging must go to stderr.
console.log = (...args) => console.error(...args);
// Load .env from the project folder, whatever directory the MCP client launches us from.
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true });

const mongoose = require('mongoose');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createServer } = require('./server');
const { createAuthenticator } = require('./auth');

async function main() {
	const { DB, ATECO_MCP_USER_ID, ATECO_MCP_TOKEN } = process.env;
	if (!DB) throw new Error('DB (MongoDB connection string) is not set');
	if (!ATECO_MCP_USER_ID || !ATECO_MCP_TOKEN) {
		throw new Error('ATECO_MCP_USER_ID and ATECO_MCP_TOKEN are required. A supervisor can create a token with: node scripts/create-mcp-token.js <userId>');
	}

	await mongoose.connect(DB);
	const authenticate = createAuthenticator({ userId: ATECO_MCP_USER_ID, token: ATECO_MCP_TOKEN });
	const { actor } = await authenticate(); // fail fast, before any client connects
	const enableWrites = /^(1|true|yes)$/i.test(process.env.ATECO_MCP_ENABLE_WRITES || '');
	console.error(`[mcp] ateco-wqt ready, acting as supervisor "${actor.name}" (${actor.userId}). ${enableWrites ? 'WRITES ENABLED (preview + confirm).' : 'Read-only.'}`);

	const server = createServer({ authenticate, enableWrites });
	await server.connect(new StdioServerTransport());

	const shutdown = async () => { await mongoose.disconnect(); process.exit(0); };
	process.on('SIGINT', shutdown);
	process.on('SIGTERM', shutdown);
}

main().catch((err) => { console.error(`[mcp] failed to start: ${err.message}`); process.exit(1); });
