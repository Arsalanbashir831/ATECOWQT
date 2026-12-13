// Atomic, collision-free record numbers (replaces "last document by _id, plus one").
const Counter = require('../models/counterModel');

const FIRST_NUMBER = 1000;

// First use of a counter: seed it from the highest count already in the collection,
// so numbering continues where the old scheme left off. Safe under concurrency.
async function ensureCounter(name, Model) {
	if (await Counter.exists({ _id: name })) return;

	const top = await Model.findOne({ count: { $type: 'number' } }).sort({ count: -1 }).select('count').lean();
	const highest = top && Number.isFinite(top.count) ? top.count : 0;
	const seed = Math.max(highest, FIRST_NUMBER - 1);

	try {
		await Counter.updateOne({ _id: name }, { $setOnInsert: { seq: seed } }, { upsert: true });
	} catch (err) {
		if (err.code !== 11000) throw err; // another process seeded it first: that is fine
	}
}

async function nextCount(name, Model) {
	await ensureCounter(name, Model);
	const doc = await Counter.findOneAndUpdate({ _id: name }, { $inc: { seq: 1 } }, { new: true });
	return doc.seq;
}

// Give a number back after a failed create so a rejected form does not leave a gap in printed serials.
// Only succeeds while nobody else has taken a later number; otherwise the gap stays (harmless).
async function releaseCount(name, count) {
	if (!Number.isFinite(count)) return false;
	const doc = await Counter.findOneAndUpdate({ _id: name, seq: count }, { $inc: { seq: -1 } });
	return Boolean(doc);
}

module.exports = { nextCount, releaseCount, FIRST_NUMBER };
