// Phase 2 data migration. Safe to run repeatedly. Dry run by default.
//
//   node scripts/migrate-001.js            # report only, changes nothing
//   node scripts/migrate-001.js --apply    # backfill isDeleted, seed counters, build unique indexes
//
// TAKE A BACKUP FIRST (mongodump). The script refuses to touch anything if it finds duplicate numbers.
const mongoose = require('mongoose');
const Certificate = require('../models/certificateModel');
const Operator = require('../models/operatorModel');
const Card = require('../models/cardModel');
const AasiaSteelCard = require('../models/aasiaSteelCardModel');
const Report = require('../models/reportModel');
const Counter = require('../models/counterModel');
const { FIRST_NUMBER } = require('../services/numbering');

const TARGETS = [
	{ label: 'certificates', Model: Certificate, idField: 'certificateNo', counter: 'certificates' },
	{ label: 'operators', Model: Operator, idField: 'operatorNo', counter: 'operators' },
	{ label: 'cards', Model: Card, idField: 'card_no', counter: 'cards' },
	{ label: 'aasia steel cards', Model: AasiaSteelCard, idField: 'card_no', counter: 'aasiaSteelCards' },
	{ label: 'reports', Model: Report, idField: 'doc_id', counter: null },
];

async function inspect({ Model, idField, counter }) {
	const duplicates = await Model.aggregate([
		{ $match: { [idField]: { $type: 'string' } } },
		{ $group: { _id: `$${idField}`, n: { $sum: 1 } } },
		{ $match: { n: { $gt: 1 } } },
	]);
	const top = counter ? await Model.findOne({ count: { $type: 'number' } }).sort({ count: -1 }).select('count').lean() : null;
	return {
		total: await Model.countDocuments(),
		missingNumber: await Model.countDocuments({ [idField]: { $not: { $type: 'string' } } }),
		missingIsDeleted: await Model.countDocuments({ isDeleted: { $exists: false } }),
		duplicates: duplicates.map((d) => `${d._id} (x${d.n})`),
		highestCount: top ? top.count : 0,
		currentSeq: counter ? ((await Counter.findById(counter).lean()) || {}).seq : undefined,
	};
}

async function run({ apply = false, log = console.log } = {}) {
	const report = [];
	for (const target of TARGETS) report.push({ target, ...(await inspect(target)) });

	for (const r of report) {
		log(`${r.target.label}: ${r.total} docs | ${r.missingIsDeleted} need isDeleted | ${r.missingNumber} without ${r.target.idField}` +
			(r.target.counter ? ` | highest count ${r.highestCount}, counter ${r.currentSeq === undefined ? 'not created' : r.currentSeq}` : ''));
		if (r.duplicates.length) log(`  DUPLICATE ${r.target.idField}: ${r.duplicates.join(', ')}`);
	}

	const blocked = report.filter((r) => r.duplicates.length);
	if (blocked.length) {
		log('\nABORTED: duplicate numbers exist. Fix them by hand (renumber or merge), then run again. Nothing was changed.');
		return { ok: false, applied: false, report };
	}
	if (!apply) {
		log('\nDry run: nothing changed. Re-run with --apply to migrate.');
		return { ok: true, applied: false, report };
	}

	for (const r of report) {
		const { Model, counter } = r.target;
		await Model.updateMany({ isDeleted: { $exists: false } }, { $set: { isDeleted: false } });
		if (counter) {
			// $max: never moves a live counter backwards, only lifts it to the highest existing number.
			await Counter.updateOne({ _id: counter }, { $max: { seq: Math.max(r.highestCount, FIRST_NUMBER - 1) } }, { upsert: true });
		}
		await Model.createIndexes();
		log(`migrated ${r.target.label}`);
	}
	log('\nDone.');
	return { ok: true, applied: true, report };
}

module.exports = { run };

if (require.main === module) {
	require('dotenv').config();
	if (!process.env.DB) { console.error('DB env var is not set.'); process.exit(1); }
	const apply = process.argv.includes('--apply');
	mongoose.connect(process.env.DB)
		.then(() => { console.log(`Connected to database "${mongoose.connection.name}" on ${mongoose.connection.host}\n`); return run({ apply }); })
		.then((result) => mongoose.disconnect().then(() => process.exit(result.ok ? 0 : 2)))
		.catch((err) => { console.error('Migration failed:', err); process.exit(1); });
}
