// routes/operator.js
const express = require("express");
const qrcode = require("qrcode");
const { operator: operators } = require("../services");
const awsFormat = require("../utils/awsOperatorFormat");
const { ctxOf, isSupervisor, assignNumbers, SUPERVISOR_GATE } = require("./helpers");
const { buildViewUrl } = require("../services/media");

function setOperatorNoFromParam(req, res, next) {
	req.operatorNo = req.params.operatorNo;
	next();
}

// Public QR pages hide deleted records from everyone except supervisors.
const loadForView = (req) => operators.get(req.params.operatorNo, { includeDeleted: true }).then(
	(record) => (record.isDeleted && !isSupervisor(req) ? null : record),
	(err) => { if (err.status === 404) return null; throw err; }
);

module.exports = (upload) => {
	const router = express.Router();
	router.use(SUPERVISOR_GATE); // only QR "view" pages are public

	// show the form
	router.get("/", (req, res) => res.render("insertOperator", { awsFormat }));

	// handle insert
	router.post("/insert", assignNumbers(operators), upload.single('profile'), async (req, res, next) => {
		try {
			if (req.fileError) {
				await operators.release(req.ids);
				throw new Error(`File upload error: ${req.fileError.message}`);
			}
			const record = await operators.create(ctxOf(req), {
				fields: req.body,
				imageUrl: req.file && req.file.path,
				allocated: req.ids,
			});
			res.redirect(`/operator/view/${record.operatorNo}`);
		} catch (err) {
			console.error('Error in operator insertion:', err.message);
			next(err);
		}
	});

	// VIEW
	router.get("/view/:operatorNo", async (req, res, next) => {
		try {
			const record = await loadForView(req);
			if (!record) return res.render("dataLost");
			res.render("viewOperator", { record });
		} catch (err) {
			next(err);
		}
	});

	// VIEW in AWS D1.1 format
	router.get("/view-aws/:operatorNo", async (req, res, next) => {
		try {
			const record = await loadForView(req);
			if (!record) return res.render("dataLost");

			// QR that opens this AWS-format view (the stored qrLink opens the ASME view)
			let awsQr = record.qrLink;
			try {
				awsQr = await qrcode.toDataURL(buildViewUrl(`/operator/view-aws/${record.operatorNo}`), { margin: 1, width: 200 });
			} catch (qrErr) {
				console.error('AWS QR generation failed, using stored QR:', qrErr);
			}

			res.render("viewOperatorAws", {
				record,
				awsQr,
				awsRows: awsFormat.awsRowsFor(record),
				awsTitle: record.awsVariablesTitle || awsFormat.AWS_DEFAULT_TITLE,
				awsLaw: record.awsLawName || awsFormat.AWS_DEFAULT_LAW,
			});
		} catch (err) {
			next(err);
		}
	});

	// DUPLICATE
	router.post("/duplicate/:operatorNo", async (req, res, next) => {
		try {
			const copy = await operators.duplicate(ctxOf(req), req.params.operatorNo);
			res.redirect(`/operator/edit/${copy.operatorNo}`);
		} catch (err) {
			next(err);
		}
	});

	// UPDATE (render edit form)
	const renderEditForm = async (req, res, next) => {
		try {
			const record = await operators.get(req.params.operatorNo);
			res.render("EditOperator", { record, awsFormat, awsRows: awsFormat.awsRowsFor(record) });
		} catch (err) {
			next(err);
		}
	};
	router.get("/edit/:operatorNo", setOperatorNoFromParam, renderEditForm);
	router.post("/edit/:operatorNo", setOperatorNoFromParam, renderEditForm);

	// UPDATE (apply changes)
	router.post("/update/:operatorNo", setOperatorNoFromParam, upload.single('profile'), async (req, res, next) => {
		try {
			if (req.fileError) throw new Error(`File upload error: ${req.fileError.message}`);
			const operatorNo = req.params.operatorNo;
			await operators.update(ctxOf(req), operatorNo, {
				fields: req.body, imageUrl: req.file && req.file.path, mode: 'form',
			});
			res.redirect(`/operator/view/${operatorNo}`);
		} catch (err) {
			next(err);
		}
	});

	// DELETE = soft delete (recoverable)
	router.post("/delete/:operatorNo", async (req, res, next) => {
		try {
			await operators.softDelete(ctxOf(req), req.params.operatorNo, { reason: req.body && req.body.reason });
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	router.post("/restore/:operatorNo", async (req, res, next) => {
		try {
			await operators.restore(ctxOf(req), req.params.operatorNo);
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	// LIST all active operators
	router.get("/list", async (req, res, next) => {
		try {
			res.render("operatorList", { operators: await operators.list({ includeDeleted: false }) });
		} catch (err) {
			next(err);
		}
	});

	return router;
};
