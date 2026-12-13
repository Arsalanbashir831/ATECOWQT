// Central, validated configuration. Secrets never fall back to a hardcoded value.
require("dotenv").config();
const crypto = require("crypto");

const isProduction = process.env.NODE_ENV === "production";
const MIN_SECRET_LENGTH = 32;

function fatal(message) {
	console.error(`FATAL CONFIG ERROR: ${message}`);
	process.exit(1);
}

function resolveSecret(name) {
	const value = process.env[name];
	if (value && value.length >= MIN_SECRET_LENGTH) return value;

	if (isProduction) {
		fatal(`${name} must be set to a random string of at least ${MIN_SECRET_LENGTH} characters in production. ` +
			`Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"`);
	}

	console.warn(`WARNING: ${name} is ${value ? "shorter than " + MIN_SECRET_LENGTH + " characters" : "not set"}. ` +
		`Using a random per-process secret; logins will reset whenever the server restarts.`);
	return crypto.randomBytes(48).toString("base64url");
}

const jwtSecret = resolveSecret("JWT_SECRET");
// The session is only a convenience mirror of the JWT, but keep its secret strong too.
const sessionSecret = process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= MIN_SECRET_LENGTH
	? process.env.SESSION_SECRET
	: crypto.createHmac("sha256", jwtSecret).update("session").digest("base64url");

if (isProduction && !process.env.FRONTEND_URL) {
	fatal("FRONTEND_URL must be set in production (it is encoded into every QR code).");
}

module.exports = { isProduction, jwtSecret, sessionSecret };
