// routes/card.js
const express = require("express");
const cloudinary = require("cloudinary").v2;
const https = require("https");
const { card: cards } = require("../services");
const { ctxOf, isSupervisor, assignNumbers, SUPERVISOR_GATE } = require("./helpers");

// Cards up to this number were lost in an incident; a recovered image may exist on Cloudinary.
const LOST_RECORD_MAX = 955;

function checkFileExists(url) {
	return new Promise((resolve) => {
		https.request(url, { method: 'HEAD' }, (res) => {
			resolve(res.statusCode === 200);
		}).on('error', () => resolve(false)).end();
	});
}

function setCardNoFromParam(req, res, next) {
	req.card_no = req.params.card_no;
	next();
}

module.exports = (upload) => {
	const router = express.Router();
	router.use(SUPERVISOR_GATE); // only QR "view" pages are public

	// form
	router.get("/", (req, res) => res.render("insertCard"));

	// INSERT
	router.post("/insert", assignNumbers(cards), upload.single("card"), async (req, res, next) => {
		try {
			if (req.fileError) {
				await cards.release(req.ids);
				throw new Error(`File upload error: ${req.fileError.message}`);
			}
			const record = await cards.create(ctxOf(req), {
				fields: req.body,
				imageUrl: req.file && req.file.path,
				allocated: req.ids,
			});
			res.render("viewCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// EDIT
	router.get("/edit/:card_no", async (req, res, next) => {
		try {
			res.render("editCard", { record: await cards.get(req.params.card_no) });
		} catch (err) {
			next(err);
		}
	});

	// DUPLICATE
	router.post("/duplicate/:card_no", async (req, res, next) => {
		try {
			const copy = await cards.duplicate(ctxOf(req), req.params.card_no);
			res.redirect(`/card/edit/${copy.card_no}`);
		} catch (err) {
			next(err);
		}
	});

	// VIEW (public via QR code; deleted cards are only visible to supervisors)
	router.get("/view/:card_no", async (req, res, next) => {
		try {
			const cn = req.params.card_no;

			const match = cn.match(/c-(\d+)/);
			if (match && parseInt(match[1], 10) <= LOST_RECORD_MAX) {
				// Note: "Add random characters to public ID" must be disabled in Cloudinary for recovered files.
				const expectedUrl = `https://res.cloudinary.com/${cloudinary.config().cloud_name}/image/upload/${cn}.png`;
				return (await checkFileExists(expectedUrl)) ? res.redirect(expectedUrl) : res.render("dataLost");
			}

			const record = await cards.get(cn, { includeDeleted: true }).catch((err) => {
				if (err.status === 404) return null;
				throw err;
			});
			if (!record || (record.isDeleted && !isSupervisor(req))) return res.render("dataLost");
			res.render("viewCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// UPDATE
	router.post("/update/:card_no", setCardNoFromParam, upload.single("card"), async (req, res, next) => {
		try {
			if (req.fileError) throw new Error(`File upload error: ${req.fileError.message}`);
			const cn = req.params.card_no;
			await cards.update(ctxOf(req), cn, { fields: req.body, imageUrl: req.file && req.file.path, mode: 'form' });
			res.redirect(`/card/view/${cn}`);
		} catch (err) {
			next(err);
		}
	});

	// DELETE = soft delete (recoverable)
	router.post("/delete/:card_no", async (req, res, next) => {
		try {
			await cards.softDelete(ctxOf(req), req.params.card_no, { reason: req.body && req.body.reason });
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	router.post("/restore/:card_no", async (req, res, next) => {
		try {
			await cards.restore(ctxOf(req), req.params.card_no);
			res.redirect("/supervisor");
		} catch (err) {
			next(err);
		}
	});

	return router;
};
