// Backup: a mongodump of the whole database plus (optionally) a manifest of every Cloudinary asset.
// Read-only against both services. Writes to ./backups/<timestamp>/ (git-ignored).
//
//   node scripts/backup.js                  # database + Cloudinary manifest
//   node scripts/backup.js --skip-assets    # database only
//   node scripts/backup.js --out /path      # different folder
//
// Restore: see docs/RUNBOOK.md ("Restore from backup").
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PREFIXES = ['certificates', 'operators', 'cards', 'aasia-steel-cards'];

// The connection string holds the DB password, so it goes to mongodump through a private
// config file rather than the command line (command lines are visible to other users via `ps`).
function dumpDatabase(uri, archivePath) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ateco-dump-'));
	const configFile = path.join(dir, 'mongodump.yaml');
	fs.writeFileSync(configFile, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
	try {
		const result = spawnSync('mongodump', [`--config=${configFile}`, `--archive=${archivePath}`, '--gzip'], { encoding: 'utf8' });
		if (result.error) throw new Error(`could not run mongodump (${result.error.message}). Install the MongoDB Database Tools.`);
		if (result.status !== 0) throw new Error(`mongodump failed: ${String(result.stderr).replace(uri, '<uri>').trim().slice(-500)}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

async function assetManifest(cloudinary) {
	const assets = [];
	for (const prefix of PREFIXES) {
		let cursor;
		do {
			const page = await cloudinary.api.resources({ type: 'upload', prefix: `${prefix}/`, max_results: 500, next_cursor: cursor });
			for (const r of page.resources) assets.push({ public_id: r.public_id, url: r.secure_url, bytes: r.bytes, format: r.format, created_at: r.created_at });
			cursor = page.next_cursor;
		} while (cursor);
	}
	return assets;
}

async function run({ uri, outDir, withAssets = true, cloudinary, log = console.log } = {}) {
	if (!uri) throw new Error('DB is not set');
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	const dir = path.join(outDir, stamp);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

	const archive = path.join(dir, 'database.archive.gz');
	dumpDatabase(uri, archive);
	log(`database -> ${archive} (${(fs.statSync(archive).size / 1024).toFixed(0)} KB)`);

	let assets;
	if (withAssets) {
		assets = await assetManifest(cloudinary);
		fs.writeFileSync(path.join(dir, 'cloudinary-assets.json'), JSON.stringify(assets, null, 1));
		log(`cloudinary manifest -> ${assets.length} assets`);
	}
	return { dir, archive, assets: assets && assets.length };
}

if (require.main === module) {
	require('dotenv').config();
	const args = process.argv.slice(2);
	const outIdx = args.indexOf('--out');
	const outDir = outIdx >= 0 ? path.resolve(args[outIdx + 1]) : path.join(__dirname, '..', 'backups');
	const withAssets = !args.includes('--skip-assets');
	if (withAssets) require('./cloudinary-config');
	run({ uri: process.env.DB, outDir, withAssets, cloudinary: require('cloudinary').v2 })
		.then(({ dir }) => console.log(`Backup complete: ${dir}`))
		.catch((err) => { console.error(err.message); process.exit(1); });
}

module.exports = { run, dumpDatabase, assetManifest };
