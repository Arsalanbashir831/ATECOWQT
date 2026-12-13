// routes/certificate.js
const express = require("express");
const cloudinary = require("cloudinary").v2;
const https = require("https");
const { certificate: certificates } = require("../services");
const { ctxOf, isSupervisor, assignNumbers, SUPERVISOR_GATE } = require("./helpers");

// Certificates up to this number were lost in an incident; a recovered image may exist on Cloudinary.
const LOST_RECORD_MAX = 951;

function checkFileExists(url) {
	return new Promise((resolve) => {
		https.request(url, { method: 'HEAD' }, (res) => {
			resolve(res.statusCode === 200);
		}).on('error', () => resolve(false)).end();
	});
}

function setCertNoFromParam(req, res, next) {
	req.certificateNo = req.params.certificateNo;
	next();
}

module.exports = (upload) => {
	const router = express.Router();
	router.use(SUPERVISOR_GATE); // only QR "view" pages are public

	// show the form
	router.get("/", (req, res) => res.render("insertCertificate"));

	// handle insert
	router.post("/insert", assignNumbers(certificates), upload, async (req, res, next) => {
		try {
			if (req.fileError) {
				await certificates.release(req.ids);
				throw new Error(`File upload error: ${req.fileError.message}`);
			}
			const record = await certificates.create(ctxOf(req), {
				fields: req.body,
				imageUrl: req.file && req.file.path,
				allocated: req.ids,
			});
			res.redirect(`/certificate/view/${record.certificateNo}`);
		} catch (err) {
			console.error('Error in certificate insertion:', err.message);
			next(err);
		}
	});

	// VIEW (public via QR code; deleted certificates are only visible to supervisors)
	router.get("/view/:certificateNo", async (req, res, next) => {
		try {
			const certNo = req.params.certificateNo;

			const match = certNo.match(/certificate_(\d+)/);
			if (match && parseInt(match[1], 10) <= LOST_RECORD_MAX) {
				// Note: "Add random characters to public ID" must be disabled in Cloudinary for recovered files.
				const expectedUrl = `https://res.cloudinary.com/${cloudinary.config().cloud_name}/image/upload/${certNo}.png`;
				return (await checkFileExists(expectedUrl)) ? res.redirect(expectedUrl) : res.render("dataLost");
			}

			const record = await certificates.get(certNo, { includeDeleted: true }).catch((err) => {
				if (err.status === 404) return null;
				throw err;
			});
			if (!record || (record.isDeleted && !isSupervisor(req))) return res.render("dataLost");

			res.render("viewCertificate", { record });
		} catch (err) {
			next(err);
		}
	});

	// DUPLICATE
	router.post("/duplicate/:certificateNo", async (req, res, next) => {
		try {
			const copy = await certificates.duplicate(ctxOf(req), req.params.certificateNo);
			res.redirect(`/certificate/edit/${copy.certificateNo}`);
		} catch (err) {
			next(err);
		}
	});

	// UPDATE (render edit form)
	const renderEditForm = async (req, res, next) => {
		try {
			const record = await certificates.get(req.params.certificateNo);
			res.render("EditCertificate", { record });
		} catch (err) {
			next(err);
		}
	};
	router.get("/edit/:certificateNo", setCertNoFromParam, renderEditForm);
	router.post("/edit/:certificateNo", setCertNoFromParam, renderEditForm);

	// UPDATE (apply changes)
	router.post("/update/:certificateNo", setCertNoFromParam, upload, async (req, res, next) => {
		try {
			if (req.fileError) throw new Error(`File upload error: ${req.fileError.message}`);
			const certNo = req.params.certificateNo;
			await certificates.update(ctxOf(req), certNo, {
				fields: req.body, imageUrl: req.file && req.file.path, mode: 'form',
			});
			res.redirect(`/certificate/view/${certNo}`);
		} catch (err) {
			next(err);
		}
	});

	// DELETE = soft delete. The record and its images are kept and can be restored.
	router.post("/delete/:certificateNo", async (req, res, next) => {
		try {
			await certificates.softDelete(ctxOf(req), req.params.certificateNo, { reason: req.body && req.body.reason });
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	// RESTORE
	router.post("/restore/:certificateNo", async (req, res, next) => {
		try {
			await certificates.restore(ctxOf(req), req.params.certificateNo);
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	return router;
};
