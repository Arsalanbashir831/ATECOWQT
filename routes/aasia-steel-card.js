// routes/aasia-steel-card.js
const express = require("express");
const { aasiaCard: cards } = require("../services");
const { ctxOf, isSupervisor, assignNumbers, SUPERVISOR_GATE } = require("./helpers");

function setCardNoFromParam(req, res, next) {
	req.card_no = req.params.card_no;
	next();
}

const uploadFailed = (res, err) => res.status(400).json({ error: 'File upload failed', message: err.message });

module.exports = (upload) => {
	const router = express.Router();
	router.use(SUPERVISOR_GATE); // only QR "view" pages are public

	// form
	router.get("/", (req, res) => res.render("insertAasiaSteelCard"));

	// INSERT
	router.post("/insert", assignNumbers(cards), upload, async (req, res, next) => {
		try {
			if (req.fileError || !req.file) {
				await cards.release(req.ids);
				if (req.fileError) return uploadFailed(res, req.fileError);
				return res.status(400).json({ error: 'No file uploaded', message: 'Please select an image file' });
			}

			const record = await cards.create(ctxOf(req), { fields: req.body, imageUrl: req.file.path, allocated: req.ids });
			res.render("viewAasiaSteelCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// EDIT
	router.get("/edit/:card_no", async (req, res, next) => {
		try {
			res.render("editAasiaSteelCard", { record: await cards.get(req.params.card_no) });
		} catch (err) {
			next(err);
		}
	});

	// DUPLICATE
	router.post("/duplicate/:card_no", async (req, res, next) => {
		try {
			const copy = await cards.duplicate(ctxOf(req), req.params.card_no);
			res.redirect(`/aasia-steel-card/edit/${copy.card_no}`);
		} catch (err) {
			next(err);
		}
	});

	// VIEW (public via QR code; deleted cards are only visible to supervisors)
	router.get("/view/:card_no", async (req, res, next) => {
		try {
			const record = await cards.get(req.params.card_no, { includeDeleted: true }).catch((err) => {
				if (err.status === 404) return null;
				throw err;
			});
			if (!record || (record.isDeleted && !isSupervisor(req))) return res.render("dataLost");
			res.render("viewAasiaSteelCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// UPDATE
	router.post("/update/:card_no", setCardNoFromParam, upload, async (req, res, next) => {
		try {
			if (req.fileError) return uploadFailed(res, req.fileError);
			const cn = req.params.card_no;
			await cards.update(ctxOf(req), cn, { fields: req.body, imageUrl: req.file && req.file.path, mode: 'form' });
			res.redirect(`/aasia-steel-card/view/${cn}`);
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
