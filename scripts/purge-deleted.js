// Permanently removes records that were soft-deleted long enough ago, plus their Cloudinary images.
// This is the ONLY way records are hard-deleted now. Dry run by default.
//
//   node scripts/purge-deleted.js                      # list what would be purged (older than 90 days)
//   node scripts/purge-deleted.js --days 30            # different retention
//   node scripts/purge-deleted.js --apply              # actually delete
const mongoose = require('mongoose');
const entities = require('../services/entities');
const media = require('../services/media');
const audit = require('../services/audit');

const DAY = 24 * 60 * 60 * 1000;

async function run({ days = 90, apply = false, log = console.log } = {}) {
	const cutoff = new Date(Date.now() - days * DAY);
	const purged = [];

	for (const service of Object.values(entities)) {
		const { cfg } = service;
		const records = await cfg.Model.find({ isDeleted: true, deletedAt: { $lt: cutoff } });
		for (const record of records) {
			const id = record[cfg.idField];
			log(`${apply ? 'PURGE' : 'would purge'} ${cfg.key} ${id} (deleted ${record.deletedAt.toISOString()} by ${record.deletedBy || '?'})`);
			if (!apply) continue;

			await media.destroy([`${cfg.folder(id)}/${cfg.imageId(id)}`, `${cfg.folder(id)}/${cfg.qrId(id)}`]);
			await media.destroyFolder(cfg.folder(id));
			await cfg.Model.deleteOne({ _id: record._id });
			await audit.record({ ctx: { actor: { userId: 'purge-script', name: 'purge-deleted.js', role: 'system' }, via: 'script' },
				action: 'purge', entity: cfg.key, entityNo: id, note: `deleted ${record.deletedAt.toISOString()} by ${record.deletedBy}` });
			purged.push({ entity: cfg.key, id });
		}
	}
	log(apply ? `\nPurged ${purged.length} record(s).` : `\nDry run: nothing deleted. Re-run with --apply to purge.`);
	return { purged, cutoff };
}

module.exports = { run };

if (require.main === module) {
	require('dotenv').config();
	if (!process.env.DB) { console.error('DB env var is not set.'); process.exit(1); }
	const argv = process.argv;
	const days = argv.includes('--days') ? Number(argv[argv.indexOf('--days') + 1]) : 90;
	if (!Number.isFinite(days) || days < 1) { console.error('--days must be a positive number'); process.exit(1); }
	require('./cloudinary-config');
	mongoose.connect(process.env.DB)
		.then(() => run({ days, apply: argv.includes('--apply') }))
		.then(() => mongoose.disconnect())
		.catch((err) => { console.error('Purge failed:', err); process.exit(1); });
}
