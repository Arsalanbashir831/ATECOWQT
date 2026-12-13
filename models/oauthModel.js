// Storage for the hosted MCP server's OAuth flow. Secrets (codes, tokens) are stored only as SHA-256 hashes.
const mongoose = require('mongoose');

const clientSchema = mongoose.Schema({
	clientId: { type: String, required: true, unique: true },
	data: mongoose.Schema.Types.Mixed, // the registered client metadata (redirect URIs, name...)
	// Clients nobody has used for 180 days disappear; they simply register again.
	lastUsedAt: { type: Date, default: Date.now, expires: 180 * 24 * 3600 },
});

// One collection for every short-lived artifact: pending authorizations, codes, access and refresh tokens.
const grantSchema = mongoose.Schema({
	kind: { type: String, enum: ['pending', 'code', 'access', 'refresh'], required: true },
	hash: { type: String, required: true, unique: true }, // SHA-256 of the secret value
	clientId: String,
	userId: String,
	scopes: [String],
	redirectUri: String,
	state: String,
	codeChallenge: String,
	resource: String,
	tv: Number,        // the user's tokenVersion when issued; bumping it revokes everything
	family: String,    // groups the code and every token descended from it, for replay revocation
	attempts: { type: Number, default: 0 },
	usedAt: Date,
	expiresAt: { type: Date, required: true, index: { expires: 0 } }, // MongoDB removes expired rows
});
grantSchema.index({ family: 1, kind: 1 });

module.exports = {
	OAuthClient: mongoose.models.OAuthClient || mongoose.model('OAuthClient', clientSchema),
	OAuthGrant: mongoose.models.OAuthGrant || mongoose.model('OAuthGrant', grantSchema),
};
