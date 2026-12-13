// Per-entity configuration for recordService. Behaviour here mirrors what the old route handlers did.
const Certificate = require('../models/certificateModel');
const Operator = require('../models/operatorModel');
const Card = require('../models/cardModel');
const AasiaSteelCard = require('../models/aasiaSteelCardModel');
const { duplicateTableData } = require('../utils/duplicateRecord');
const { createRecordService, isBlank } = require('./recordService');

const toArray = (value) => (value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]);

// A key that was supplied as a blank/missing value gets its default; a key that was not supplied
// at all keeps whatever the record already has (important for partial updates).
function defaultIfBlank(data, existing, key, fallback) {
	const blank = key in data ? isBlank(data[key]) : isBlank(existing && existing[key]);
	if (blank) data[key] = fallback;
}

function parseJson(value) {
	if (typeof value !== 'string') return value;
	try { return JSON.parse(value); } catch (err) { console.error('Failed to parse tableData', err.message); return value; }
}

// ---------------------------------------------------------------- certificate
const CERT_TITLE = 'Welder / Welder operator performance Qualification Record';
const CERT_NAME_LABEL = "Welder's/Welder Operator's Name";
const CERT_ID_LABEL = 'Welder Id No';

function certAttributes(fields) {
	const keys = toArray(fields.attrKeys);
	const values = toArray(fields.attrValues);
	const ranges = toArray(fields.attrRanges);
	return keys
		.map((key, i) => ({ key, value: values[i] || '', range: ranges[i] || '' }))
		.filter((attr) => attr.key && String(attr.key).trim() !== '');
}

const certificate = createRecordService({
	key: 'certificate', label: 'Certificate', Model: Certificate, idField: 'certificateNo', counter: 'certificates',
	imageField: 'profilePic', qrField: 'qrLink', copyFormat: 'jpg',
	folder: (id) => `certificates/${id}`, imageId: (id) => `cert-${id}`, qrId: (id) => `cert-${id}-qr`,
	viewPath: (id) => `/certificate/view/${id}`,
	required: ['clientName', 'welderName'],
	searchFields: ['certificateNo', 'welderName', 'clientName', 'welderId', 'iqamaNo'],
	allocate: (n) => ({ count: n, certificateNo: `certificate_${n}`, welderId: `w-${n}` }),
	prepareCreate({ data, ids, fields }) {
		data.attributes = certAttributes(fields);
		data.certificateTitle = fields.certificateTitle || CERT_TITLE;
		data.welderNameLabel = fields.welderNameLabel || CERT_NAME_LABEL;
		data.welderIdLabel = fields.welderIdLabel || CERT_ID_LABEL;
		data.tempCertificateNo = fields.tempCertificateNo || ids.certificateNo;
		return data;
	},
	prepareUpdate({ data, existing, fields, id, mode }) {
		if (mode === 'form' || fields.attrKeys !== undefined) data.attributes = certAttributes(fields);
		if (mode === 'form') {
			// Unchecked checkboxes are simply absent from a form post: that means "cleared".
			for (const key of ['virtualInspectorChecked', 'radiographyChecked', 'mechTestChecked']) data[key] = fields[key] || '';
		}
		defaultIfBlank(data, existing, 'certificateTitle', CERT_TITLE);
		defaultIfBlank(data, existing, 'welderNameLabel', CERT_NAME_LABEL);
		defaultIfBlank(data, existing, 'welderIdLabel', CERT_ID_LABEL);
		defaultIfBlank(data, existing, 'tempCertificateNo', id);
		return data;
	},
	duplicateOverrides: (source, ids) => ({ tempCertificateNo: ids.certificateNo }),
});

// ------------------------------------------------------------------- operator
const operator = createRecordService({
	key: 'operator', label: 'Operator', Model: Operator, idField: 'operatorNo', counter: 'operators',
	imageField: 'profilePic', qrField: 'qrLink',
	folder: (id) => `operators/${id}`, imageId: (id) => `operator-${id}`, qrId: (id) => `operator-${id}-qr`,
	viewPath: (id) => `/operator/view/${id}`,
	required: ['operatorName'],
	searchFields: ['operatorNo', 'operatorName', 'operatorId', 'certificateNo', 'clientName', 'iqamaPassport'],
	allocate: (n) => ({ count: n, operatorNo: `operator_${n}`, certificateNo: `c-${n}` }),
	prepareCreate({ data, ids, fields }) {
		// A manually supplied operator id wins; otherwise W-<count>.
		data.operatorId = typeof fields.operatorId === 'string' && fields.operatorId.trim() !== ''
			? fields.operatorId.trim() : `W-${ids.count}`;
		return data;
	},
	prepareUpdate({ data, fields, mode }) {
		// Removing every AWS row sends no awsVariables field at all: in a form post that means "empty".
		if (mode === 'form') data.awsVariables = Array.isArray(fields.awsVariables) ? fields.awsVariables : [];
		return data;
	},
});

// ---------------------------------------------------------------------- cards
const CARD_TITLE = 'Welder Qualification Card';

// The card number shown in the table (row 0, column 1) is the source of truth for tempCardNo.
function applyTempCardNo(data, fallback) {
	data.tableData = parseJson(data.tableData);
	const rows = data.tableData && data.tableData.rows;
	const hasRows = Array.isArray(rows) && rows.length > 0 && Array.isArray(rows[0]);
	const fromTable = hasRows ? rows[0][1] : null;
	const tempCardNo = typeof fromTable === 'string' && fromTable.trim() !== '' ? fromTable : fallback;
	if (hasRows) rows[0][1] = tempCardNo;
	return tempCardNo;
}

const card = createRecordService({
	key: 'card', label: 'Card', Model: Card, idField: 'card_no', counter: 'cards',
	imageField: 'image', qrField: 'qr', copyFormat: 'jpg',
	folder: (id) => `cards/${id}`, imageId: (id) => `card-${id}`, qrId: (id) => `card-${id}-qr`,
	viewPath: (id) => `/card/view/${id}`,
	searchFields: ['card_no', 'welder_name', 'welder_id', 'iqama_no', 'company'],
	allocate: (n) => ({ count: n, card_no: `c-${n}` }),
	prepareCreate({ data, ids }) {
		data.tempCardNo = applyTempCardNo(data, ids.card_no);
		data.cardTitle = data.cardTitle || CARD_TITLE;
		return data;
	},
	prepareUpdate({ data, existing, id }) {
		if ('tableData' in data) data.tempCardNo = applyTempCardNo(data, id);
		defaultIfBlank(data, existing, 'cardTitle', CARD_TITLE);
		return data;
	},
	duplicateOverrides: (source, ids) => ({
		tempCardNo: ids.card_no, tableData: duplicateTableData(source.tableData, ids.card_no),
	}),
});

// ----------------------------------------------------------- aasia steel cards
const aasiaCard = createRecordService({
	key: 'aasiaCard', label: 'Aasia Steel card', Model: AasiaSteelCard, idField: 'card_no', counter: 'aasiaSteelCards',
	imageField: 'image', qrField: 'qr', copyFormat: 'jpg',
	folder: (id) => `aasia-steel-cards/${id}`, imageId: (id) => `aasia-steel-card-${id}`, qrId: (id) => `aasia-steel-card-${id}-qr`,
	viewPath: (id) => `/aasia-steel-card/view/${id}`,
	searchFields: ['card_no', 'welder_name', 'welder_id', 'iqama_no', 'company'],
	allocate: (n) => ({ count: n, card_no: `asc-${n}` }),
	prepareCreate({ data, ids }) {
		data.tableData = parseJson(data.tableData);
		data.temp_card_no = data.temp_card_no || ids.card_no;
		return data;
	},
	prepareUpdate({ data, existing, id }) {
		if ('tableData' in data) data.tableData = parseJson(data.tableData);
		defaultIfBlank(data, existing, 'temp_card_no', id);
		return data;
	},
	duplicateOverrides: (source, ids) => ({
		temp_card_no: ids.card_no, tableData: duplicateTableData(source.tableData, ids.card_no),
	}),
});

module.exports = { certificate, operator, card, aasiaCard };
