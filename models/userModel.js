const mongoose = require('mongoose');
const userSchema = mongoose.Schema({
    userId: { type: String, required: true, unique: true, index: true },
    user_role: { type: String, enum: ['supervisor', 'inspector'], required: true },
    password: { type: String, required: true },
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true, lowercase: true },
    // SHA-256 of the MCP access token (the token itself is shown once and never stored).
    mcpTokenHash: { type: String, select: false },
    mcpTokenCreatedAt: Date,
    // Bump to sign this user out of every device at once (see scripts/revoke-sessions.js).
    tokenVersion: { type: Number, default: 0 }
}, { timestamps: true });

const User = mongoose.model("User",userSchema);
module.exports = User
