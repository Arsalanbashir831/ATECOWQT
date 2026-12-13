// Signs a user out of every device immediately (their login cookie stops working on the next request).
//
//   node scripts/revoke-sessions.js <userId>     # one user
//   node scripts/revoke-sessions.js --all        # everyone (e.g. after rotating JWT_SECRET is not enough on its own)
const mongoose = require('mongoose');
const User = require('../models/userModel');

async function revoke(userId) {
	const filter = userId ? { userId } : {};
	const result = await User.updateMany(filter, { $inc: { tokenVersion: 1 } });
	return result.matchedCount;
}

if (require.main === module) {
	require('dotenv').config();
	const arg = process.argv[2];
	if (!process.env.DB) { console.error('DB env var is not set.'); process.exit(1); }
	if (!arg) { console.error('Usage: node scripts/revoke-sessions.js <userId> | --all'); process.exit(1); }

	mongoose.connect(process.env.DB)
		.then(async () => {
			const n = await revoke(arg === '--all' ? null : arg);
			console.log(n ? `Signed out ${n} user(s).` : `No user "${arg}" found.`);
		})
		.catch((err) => { console.error(err.message); process.exitCode = 1; })
		.finally(() => mongoose.disconnect());
}

module.exports = { revoke };
