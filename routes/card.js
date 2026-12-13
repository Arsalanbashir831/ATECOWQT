// routes/card.js
const express = require("express");
const qrcode = require("qrcode");
const cloudinary = require("cloudinary").v2;
const Card = require("../models/cardModel");
const https = require("https");
const { duplicateRecordData, duplicateTableData } = require("../utils/duplicateRecord");
const { gate } = require("../middleware/auth");

function checkFileExists(url) {
	return new Promise((resolve) => {
		https.request(url, { method: 'HEAD' }, (res) => {
			resolve(res.statusCode === 200);
		}).on('error', () => resolve(false)).end();
	});
}
// before Multer runs, assign req.card_no & req.count
async function computeCardNo(req, res, next) {
	try {
		const last = await Card.findOne().sort({ _id: -1 });
		const count = last && last.count >= 1000 ? last.count + 1 : 1000;
		req.count = count;
		req.card_no = `c-${count}`;
		req.welder_id = `w-${count}`;
		next();
	} catch (err) {
		next(err);
	}
}

function setCardNoFromParam(req, res, next) {
	req.card_no = req.params.card_no;
	next();
}

function requireSupervisor(req, res, next) {
	if (req.auth && req.auth.role === "supervisor") return next();
	return res.status(403).send("Supervisor access is required");
}

module.exports = (upload) => {
	const router = express.Router();
	router.use(gate("supervisor")); // only QR "view" pages are public


	// form
	router.get("/", (req, res) => res.render("insertCard"));

	// INSERT
	router.post(
		"/insert",
		computeCardNo, // sets req.card_no, req.count
		upload.single("card"), // uses uploadCard
		async (req, res, next) => {
			try {
				// 1) get the full HTTPS URL of the uploaded photo
				const imageUrl = req.file.path;

				// 2) generate QR data URI and upload
				const viewLink = `${process.env.FRONTEND_URL}/card/view/${req.card_no}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, {
					width: 200,
					margin: 1,
				});
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `cards/${req.card_no}`,
					public_id: `card-${req.card_no}-qr`,
					overwrite: true,
				});

				// 3) create the Card with real URLs
				let cardData = { ...req.body };
				if (cardData.tableData && typeof cardData.tableData === 'string') {
					try {
						cardData.tableData = JSON.parse(cardData.tableData);
					} catch (e) {
						console.error('Failed to parse tableData', e);
					}
				}

				// Source of truth for Card No is the table row (Row 0, Col 1)
				let tempCardNoFromTable = (cardData.tableData && cardData.tableData.rows && cardData.tableData.rows.length > 0)
					? cardData.tableData.rows[0][1]
					: null;



				// Use user-provided tempCardNo as fallback if table is empty
				let tempCardNo = (tempCardNoFromTable && tempCardNoFromTable.trim() !== "")
					? tempCardNoFromTable
					: req.card_no;




				const card = await Card.create({
					...cardData,
					tableData: cardData.tableData,
					count: req.count,
					card_no: req.card_no,
					cardTitle: req.body.cardTitle || "Welder Qualification Card",
					tempCardNo: tempCardNo,
					image: imageUrl,
					qr: qrUpload.secure_url,
				});

				// Final check: Ensure the table actually shows the final tempCardNo
				if (card.tableData && card.tableData.rows && card.tableData.rows.length > 0) {
					card.tableData.rows[0][1] = tempCardNo;
					card.markModified('tableData'); // Essential for Mixed types
					await card.save();
				}

				res.render("viewCard", { record: card });
			} catch (err) {
				next(err);
			}
		}
	);

	// EDIT
	router.get("/edit/:card_no", async (req, res, next) => {
		try {
			const record = await Card.findOne({ card_no: req.params.card_no }).exec();

			if (record) {
				res.render("editCard", { record: record });
			} else {
				res.status(404).json({ Status: "FAILED" });
			}
		} catch (err) {
			next(err);
		}
	});

	// DUPLICATE
	router.post(
		"/duplicate/:card_no",
		requireSupervisor,
		computeCardNo,
		async (req, res, next) => {
			try {
				const source = await Card.findOne({ card_no: req.params.card_no });
				if (!source) return res.status(404).send("Card not found");

				const imageUpload = await cloudinary.uploader.upload(source.image, {
					folder: `cards/${req.card_no}`,
					public_id: `card-${req.card_no}`,
					format: "jpg",
					overwrite: true,
					resource_type: "image",
				});

				const viewLink = `${process.env.FRONTEND_URL || "http://localhost:4200"}/card/view/${req.card_no}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, { width: 200, margin: 1 });
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `cards/${req.card_no}`,
					public_id: `card-${req.card_no}-qr`,
					overwrite: true,
				});

				const duplicate = await Card.create(duplicateRecordData(source, {
					count: req.count,
					card_no: req.card_no,
					tempCardNo: req.card_no,
					tableData: duplicateTableData(source.tableData, req.card_no),
					image: imageUpload.secure_url,
					qr: qrUpload.secure_url,
				}));

				res.redirect(`/card/edit/${duplicate.card_no}`);
			} catch (err) {
				next(err);
			}
		}
	);

	// VIEW
	router.get("/view/:card_no", async (req, res, next) => {
		try {
			const cn = req.params.card_no;

			// Check if this is a lost record
			const match = cn.match(/c-(\d+)/);
			if (match) {
				const num = parseInt(match[1], 10);
				if (num <= 955) {
					// It's a lost record. Check Cloudinary for recovered file.
					const cloudName = cloudinary.config().cloud_name;
					// Note: user must disable "Add random characters to public ID" in Cloudinary settings
					const expectedUrl = `https://res.cloudinary.com/${cloudName}/image/upload/${cn}.png`;
					
					const exists = await checkFileExists(expectedUrl);
					if (exists) {
						return res.redirect(expectedUrl);
					} else {
						return res.render("dataLost");
					}
				}
			}

			const record = await Card.findOne({ card_no: cn });
			if (!record) return res.render("dataLost");
			res.render("viewCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// UPDATE
	router.post(
		"/update/:card_no",
		setCardNoFromParam,
		upload.single("card"),
		async (req, res, next) => {
			try {
				const cn = req.params.card_no;
				const updates = { ...req.body, card_no: cn };

				if (req.file) updates.image = req.file.path;

				const viewLink = `${process.env.FRONTEND_URL}/card/view/${cn}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, {
					width: 200,
					margin: 1,
				});
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `cards/${cn}`,
					public_id: `card-${cn}-qr`,
					overwrite: true,
				});
				updates.qr = qrUpload.secure_url;

				// preserve count only, welder_id comes from payload
				const existing = await Card.findOne({ card_no: cn });
				updates.count = existing.count;

				if (updates.tableData && typeof updates.tableData === 'string') {
					try {
						updates.tableData = JSON.parse(updates.tableData);
					} catch (e) {
						console.error('Failed to parse tableData', e);
					}
				}

				// Source of truth for Card No is the table row (Row 0, Col 1)
				let tempCardNoFromTable = (updates.tableData && updates.tableData.rows && updates.tableData.rows.length > 0)
					? updates.tableData.rows[0][1]
					: null;



				let tempCardNo = (tempCardNoFromTable && tempCardNoFromTable.trim() !== "")
					? tempCardNoFromTable
					: cn;



				updates.tempCardNo = tempCardNo;
				if (!updates.cardTitle) {
					updates.cardTitle = "Welder Qualification Card";
				}

				// Ensure the table actually shows the final tempCardNo
				if (updates.tableData && updates.tableData.rows && updates.tableData.rows.length > 0) {
					updates.tableData.rows[0][1] = tempCardNo;
				}

				await Card.findOneAndUpdate({ card_no: cn }, updates, { new: true });
				res.redirect(`/card/view/${cn}`);
			} catch (err) {
				next(err);
			}
		}
	);

	// DELETE
	router.post("/delete/:card_no", async (req, res, next) => {
		const cn = req.params.card_no;

		try {
			// destroy the main photo
			await cloudinary.uploader.destroy(`cards/${cn}/card-${cn}`, {
				resource_type: "image",
			});
			// destroy the QR
			await cloudinary.uploader.destroy(`cards/${cn}/card-${cn}-qr`, {
				resource_type: "image",
			});
			// now delete the (now empty) folder
			await cloudinary.api.delete_folder(`cards/${cn}`);

			// finally remove the DB record
			await Card.findOneAndDelete({ card_no: cn });

			res.redirect("/supervisor");
		} catch (err) {
			console.error("Cloudinary delete failed:", err);
			next(err);
		}
	});

	return router;
};
