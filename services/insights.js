// Read-only analysis over the records. Nothing in this file writes to the database.
const Certificate = require('../models/certificateModel');
const Operator = require('../models/operatorModel');
const Card = require('../models/cardModel');
const AasiaSteelCard = require('../models/aasiaSteelCardModel');
const Report = require('../models/reportModel');
const AuditLog = require('../models/auditLogModel');
const media = require('./media');

const DAY = 24 * 60 * 60 * 1000;
const ACTIVE = { isDeleted: { $ne: true } };
const norm = (value) => String(value === undefined || value === null ? '' : value).trim();
const blank = (value) => norm(value) === '';

// ----------------------------------------------------------------- date parsing
// Card dates are free text typed into a table, so accept the formats people actually use.
// Returns { date, ambiguous } or null. dd/mm/yyyy is assumed when day and month are both <= 12.
function parseLooseDate(input) {
	const text = norm(input);
	if (!text) return null;
	const build = (y, m, d, ambiguous = false) => {
		if (m < 1 || m > 12 || d < 1 || d > 31) return null;
		const date = new Date(Date.UTC(y, m - 1, d));
		return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? { date, ambiguous } : null; // rejects 31 Feb etc.
	};

	let m = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:$|[T\s])/);
	if (m) return build(+m[1], +m[2], +m[3]);

	m = text.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/);
	if (m) {
		const [a, b] = [+m[1], +m[2]];
		const year = m[3].length === 2 ? 2000 + +m[3] : +m[3];
		if (a > 12) return build(year, b, a);
		if (b > 12) return build(year, a, b);
		return build(year, b, a, a !== b); // dd/mm, flagged ambiguous unless day == month
	}

	if (/[a-z]{3}/i.test(text)) { // "12 Jan 2027", "January 12, 2027"
		const t = Date.parse(`${text} UTC`);
		if (!Number.isNaN(t)) { const d = new Date(t); return build(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()); }
	}
	return null;
}

// The card table (tableData.rows) is what supervisors edit and see; its "Date of Exp" cell is the value
// that matters, with the date_of_expiry field as a fallback.
function expiryOf(card) {
	const rows = card.tableData && Array.isArray(card.tableData.rows) ? card.tableData.rows : [];
	for (const row of rows) {
		if (!Array.isArray(row)) continue;
		for (let i = 0; i < row.length - 1; i++) {
			if (/^date\s*of\s*exp/i.test(norm(row[i])) && !blank(row[i + 1])) return { raw: norm(row[i + 1]), source: 'table' };
		}
	}
	return blank(card.date_of_expiry) ? { raw: '', source: null } : { raw: norm(card.date_of_expiry), source: 'date_of_expiry' };
}

async function expiringCards({ days = 30, includeExpired = true, now = new Date() } = {}) {
	const horizon = now.getTime() + days * DAY;
	const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	const results = [], unparseable = [];
	let checked = 0;

	for (const [type, Model, noField, nameField, idField, viewPath] of [
		['card', Card, 'card_no', 'welder_name', 'welder_id', '/card/view/'],
		['aasiaCard', AasiaSteelCard, 'card_no', 'welder_name', 'welder_id', '/aasia-steel-card/view/'],
	]) {
		const cards = await Model.find(ACTIVE).select(`${noField} ${nameField} ${idField} iqama_no company tableData date_of_expiry`).lean();
		for (const card of cards) {
			checked++;
			const expiry = expiryOf(card);
			const base = { type, no: card[noField], welderName: card[nameField], welderId: card[idField], iqamaNo: card.iqama_no, company: card.company };
			if (!expiry.raw) { unparseable.push({ ...base, reason: 'no expiry date recorded' }); continue; }
			const parsed = parseLooseDate(expiry.raw);
			if (!parsed) { unparseable.push({ ...base, reason: `could not read date "${expiry.raw}"` }); continue; }

			const time = parsed.date.getTime();
			if (time > horizon || (!includeExpired && time < today)) continue;
			results.push({
				...base, expiryDate: parsed.date.toISOString().slice(0, 10), rawExpiry: expiry.raw,
				daysLeft: Math.round((time - today) / DAY), status: time < today ? 'expired' : 'expiring',
				ambiguousDate: parsed.ambiguous || undefined, viewUrl: media.buildViewUrl(viewPath + card[noField]),
			});
		}
	}
	results.sort((a, b) => a.daysLeft - b.daysLeft);
	return { asOf: now.toISOString().slice(0, 10), windowDays: days, cardsChecked: checked, count: results.length, cards: results, unparseableCount: unparseable.length, unparseable: unparseable.slice(0, 25) };
}

// --------------------------------------------------------------- duplicate people
const idKey = (value) => norm(value).replace(/[^a-z0-9]/gi, '').toUpperCase();
const nameKey = (value) => norm(value).toLowerCase().replace(/\s+/g, ' ');

async function findDuplicatePeople({ limit = 25 } = {}) {
	const people = [];
	const add = (type, no, name, ident, extra = {}) => {
		const key = idKey(ident);
		if (key.length >= 5) people.push({ key, type, no, name: norm(name), ...extra });
	};
	for (const c of await Certificate.find(ACTIVE).select('certificateNo welderName iqamaNo').lean()) add('certificate', c.certificateNo, c.welderName, c.iqamaNo);
	for (const o of await Operator.find(ACTIVE).select('operatorNo operatorName iqamaPassport').lean()) add('operator', o.operatorNo, o.operatorName, o.iqamaPassport);
	for (const c of await Card.find(ACTIVE).select('card_no welder_name iqama_no').lean()) add('card', c.card_no, c.welder_name, c.iqama_no);
	for (const c of await AasiaSteelCard.find(ACTIVE).select('card_no welder_name iqama_no').lean()) add('aasiaCard', c.card_no, c.welder_name, c.iqama_no);
	for (const r of await Report.find().select('doc_id doc_details.welder_name doc_details.iqama_no').lean()) {
		for (const row of r.doc_details || []) add('report', r.doc_id, row.welder_name, row.iqama_no);
	}

	const groups = new Map();
	for (const p of people) {
		if (!groups.has(p.key)) groups.set(p.key, []);
		groups.get(p.key).push(p);
	}
	const found = [];
	for (const [key, members] of groups) {
		const distinct = new Set(members.map((m) => `${m.type}:${m.no}`));
		if (distinct.size < 2) continue;
		const names = [...new Set(members.map((m) => nameKey(m.name)).filter(Boolean))];
		found.push({
			idNumber: key, records: distinct.size, nameMismatch: names.length > 1, names: [...new Set(members.map((m) => m.name).filter(Boolean))],
			appearsIn: [...distinct].map((d) => { const [type, ...rest] = d.split(':'); return { type, no: rest.join(':') }; }),
		});
	}
	// Same ID under different names is the interesting case: list it first.
	found.sort((a, b) => Number(b.nameMismatch) - Number(a.nameMismatch) || b.records - a.records);
	return { peopleChecked: groups.size, groupsFound: found.length, nameMismatches: found.filter((g) => g.nameMismatch).length, groups: found.slice(0, limit) };
}

// ----------------------------------------------------------------- data quality
const CHECKS = {
	certificate: { Model: Certificate, no: 'certificateNo', select: 'certificateNo profilePic qrLink welderName clientName iqamaNo date_of_test',
		required: [['profilePic', 'missing_image'], ['qrLink', 'missing_qr'], ['welderName', 'missing_welder_name'], ['clientName', 'missing_client'], ['iqamaNo', 'missing_iqama'], ['date_of_test', 'missing_test_date']] },
	operator: { Model: Operator, no: 'operatorNo', select: 'operatorNo profilePic qrLink operatorName operatorId certificateNo iqamaPassport',
		required: [['profilePic', 'missing_image'], ['qrLink', 'missing_qr'], ['operatorName', 'missing_name'], ['operatorId', 'missing_operator_id'], ['certificateNo', 'missing_certificate_no'], ['iqamaPassport', 'missing_iqama']] },
	card: { Model: Card, no: 'card_no', select: 'card_no image qr welder_name iqama_no tempCardNo tableData date_of_expiry',
		required: [['image', 'missing_image'], ['qr', 'missing_qr'], ['welder_name', 'missing_welder_name'], ['iqama_no', 'missing_iqama']] },
	aasiaCard: { Model: AasiaSteelCard, no: 'card_no', select: 'card_no image qr welder_name iqama_no',
		required: [['image', 'missing_image'], ['qr', 'missing_qr'], ['welder_name', 'missing_welder_name'], ['iqama_no', 'missing_iqama']] },
};

async function mapLimit(items, limit, fn) {
	const out = []; let next = 0;
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) { const i = next++; out[i] = await fn(items[i]); }
	}));
	return out;
}

async function urlIsReachable(url, fetchImpl) {
	try {
		const res = await fetchImpl(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
		return res.ok;
	} catch (err) { return false; }
}

async function checkDataQuality({ types, limit = 100, verifyUrls = false, urlCheckLimit = 40, fetchImpl = fetch } = {}) {
	const wanted = (types && types.length ? types : [...Object.keys(CHECKS), 'report']);
	const issues = [];
	const urlTargets = [];
	const push = (type, no, issue, detail) => issues.push({ type, no, issue, ...(detail ? { detail } : {}) });

	for (const [type, spec] of Object.entries(CHECKS)) {
		if (!wanted.includes(type)) continue;
		for (const doc of await spec.Model.find(ACTIVE).select(spec.select).lean()) {
			const no = doc[spec.no];
			for (const [field, issue] of spec.required) if (blank(doc[field])) push(type, no, issue);
			if (type === 'card') {
				const tableNo = doc.tableData && doc.tableData.rows && doc.tableData.rows[0] ? norm(doc.tableData.rows[0][1]) : '';
				if (tableNo && doc.tempCardNo && tableNo !== norm(doc.tempCardNo)) push(type, no, 'card_number_mismatch', `table says "${tableNo}", record says "${doc.tempCardNo}"`);
				const expiry = expiryOf(doc);
				if (!expiry.raw) push(type, no, 'missing_expiry');
				else if (!parseLooseDate(expiry.raw)) push(type, no, 'unreadable_expiry', expiry.raw);
			}
			if (verifyUrls) for (const field of ['image', 'profilePic', 'qr', 'qrLink']) if (!blank(doc[field])) urlTargets.push({ type, no, field, url: doc[field] });
		}
	}
	if (wanted.includes('report')) {
		for (const r of await Report.find().select('doc_id client doc_details.welder_id doc_details.welder_name').lean()) {
			if (!r.doc_details || r.doc_details.length === 0) push('report', r.doc_id, 'no_welder_rows');
			(r.doc_details || []).forEach((row, i) => { if (blank(row.welder_id) || blank(row.welder_name)) push('report', r.doc_id, 'row_missing_welder', `row ${i + 1}`); });
			if (blank(r.client)) push('report', r.doc_id, 'missing_client');
		}
	}

	let urlsChecked = 0;
	if (verifyUrls) {
		const targets = urlTargets.slice(0, urlCheckLimit);
		urlsChecked = targets.length;
		const results = await mapLimit(targets, 5, (t) => urlIsReachable(t.url, fetchImpl));
		targets.forEach((t, i) => { if (!results[i]) push(t.type, t.no, 'unreachable_url', `${t.field}: ${t.url}`); });
	}

	const byIssue = {};
	for (const i of issues) byIssue[i.issue] = (byIssue[i.issue] || 0) + 1;
	return { totalIssues: issues.length, byIssue, shown: Math.min(issues.length, limit), issues: issues.slice(0, limit), urlsChecked: verifyUrls ? urlsChecked : 'skipped (verify_urls was false)' };
}

// ------------------------------------------------------------- dashboard + audit
async function dashboardSummary({ now = new Date() } = {}) {
	const since7 = new Date(now.getTime() - 7 * DAY), since30 = new Date(now.getTime() - 30 * DAY);
	const out = {};
	for (const [type, Model] of [['certificate', Certificate], ['operator', Operator], ['card', Card], ['aasiaCard', AasiaSteelCard]]) {
		const [active, deleted, last7, last30] = await Promise.all([
			Model.countDocuments(ACTIVE), Model.countDocuments({ isDeleted: true }),
			Model.countDocuments({ ...ACTIVE, createdAt: { $gte: since7 } }), Model.countDocuments({ ...ACTIVE, createdAt: { $gte: since30 } }),
		]);
		out[type] = { active, deleted, createdLast7Days: last7, createdLast30Days: last30 };
	}
	const reports = await Report.find().select('doc_details.status createdAt').lean();
	const statuses = {};
	let rows = 0;
	for (const r of reports) for (const row of r.doc_details || []) { rows++; const s = norm(row.status).toLowerCase() || 'unknown'; statuses[s] = (statuses[s] || 0) + 1; }
	out.report = { reports: reports.length, welderRows: rows, rowsByStatus: statuses, createdLast7Days: reports.filter((r) => r.createdAt >= since7).length };

	const expiry = await expiringCards({ days: 30, now });
	out.cardExpiry = { expiredOrExpiringWithin30Days: expiry.count, expired: expiry.cards.filter((c) => c.status === 'expired').length, noReadableExpiry: expiry.unparseableCount };
	const audit = await AuditLog.aggregate([{ $match: { at: { $gte: since7 } } }, { $group: { _id: '$action', n: { $sum: 1 } } }]);
	out.changesLast7Days = Object.fromEntries(audit.map((a) => [a._id, a.n]));
	return { asOf: now.toISOString(), ...out };
}

async function auditLog({ entity, entityNo, actorId, action, since, limit = 25 } = {}) {
	const filter = {};
	if (entity) filter.entity = entity;
	if (entityNo) filter.entityNo = entityNo;
	if (actorId) filter.actorId = actorId;
	if (action) filter.action = action;
	if (since) filter.at = { $gte: since };
	const rows = await AuditLog.find(filter).sort({ at: -1, _id: -1 }).limit(Math.min(Math.max(limit, 1), 100)).lean();
	return rows.map((r) => ({ at: r.at, actor: r.actorName || r.actorId, actorId: r.actorId, via: r.via, action: r.action, entity: r.entity, entityNo: r.entityNo, changes: r.changes, note: r.note }));
}

module.exports = { parseLooseDate, expiryOf, expiringCards, findDuplicatePeople, checkDataQuality, dashboardSummary, auditLog };
