// Compact, list-sized views of each record type, so search results stay small.
const media = require('../services/media');

const base = (type, doc, no, viewPath) => ({
	type, no, deleted: Boolean(doc.isDeleted) || undefined,
	createdAt: doc.createdAt instanceof Date ? doc.createdAt.toISOString().slice(0, 10) : undefined,
	viewUrl: viewPath ? media.buildViewUrl(`${viewPath}${no}`) : undefined,
});

const summarizers = {
	certificate: (d) => ({ ...base('certificate', d, d.certificateNo, '/certificate/view/'), welderName: d.welderName, welderId: d.welderId, clientName: d.clientName, iqamaNo: d.iqamaNo, dateOfTest: d.date_of_test }),
	operator: (d) => ({ ...base('operator', d, d.operatorNo, '/operator/view/'), operatorName: d.operatorName, operatorId: d.operatorId, certificateNo: d.certificateNo, clientName: d.clientName, iqamaPassport: d.iqamaPassport, dateOfIssue: d.dateOfIssue }),
	card: (d) => ({ ...base('card', d, d.card_no, '/card/view/'), cardNumber: d.tempCardNo, welderName: d.welder_name, welderId: d.welder_id, iqamaNo: d.iqama_no, company: d.company, dateOfExpiry: d.date_of_expiry }),
	aasiaCard: (d) => ({ ...base('aasiaCard', d, d.card_no, '/aasia-steel-card/view/'), cardNumber: d.temp_card_no, welderName: d.welder_name, welderId: d.welder_id, iqamaNo: d.iqama_no, company: d.company }),
	report: (d) => ({ ...base('report', d, d.doc_id), client: d.client, project: d.project_details, preparedBy: d.prep_by, welderRows: (d.doc_details || []).length, welders: (d.doc_details || []).slice(0, 5).map((r) => r.welder_name || r.welder_id) }),
};

// Full record for get_record: plain object, internal Mongo fields removed.
function fullRecord(type, doc) {
	const { _id, __v, ...rest } = doc.toObject({ getters: false });
	return { ...rest, ...(type === 'report' ? {} : { viewUrl: summarizers[type](doc).viewUrl }) };
}

module.exports = { summarizers, fullRecord };
