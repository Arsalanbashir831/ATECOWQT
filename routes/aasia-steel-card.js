// routes/aasia-steel-card.js
const express = require("express");
const qrcode = require("qrcode");
const cloudinary = require("cloudinary").v2;
const AasiaSteelCard = require("../models/aasiaSteelCardModel");
const { duplicateRecordData, duplicateTableData } = require("../utils/duplicateRecord");
const { gate } = require("../middleware/auth");

// before Multer runs, assign req.card_no & req.count
async function computeCardNo(req, res, next) {
	try {
		const last = await AasiaSteelCard.findOne().sort({ _id: -1 });
		const count = last && last.count >= 1000 ? last.count + 1 : 1000;
		req.count = count;
		req.card_no = `asc-${count}`;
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
	router.get("/", (req, res) => res.render("insertAasiaSteelCard"));

	// INSERT
	router.post(
		"/insert",
		computeCardNo, // sets req.card_no, req.count
		upload, // uses custom upload middleware
		async (req, res, next) => {
			try {
				// Check for file upload errors
				if (req.fileError) {
					console.error('File upload error:', req.fileError);
					return res.status(400).json({ 
						error: 'File upload failed', 
						message: req.fileError.message 
					});
				}

				// Check if file was uploaded
				if (!req.file) {
					return res.status(400).json({ 
						error: 'No file uploaded', 
						message: 'Please select an image file' 
					});
				}

				// 1) get the full HTTPS URL of the uploaded photo
				const imageUrl = req.file.path;

				// 2) generate QR data URI and upload
				const viewLink = `${process.env.FRONTEND_URL}/aasia-steel-card/view/${req.card_no}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, {
					width: 200,
					margin: 1,
				});
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `aasia-steel-cards/${req.card_no}`,
					public_id: `aasia-steel-card-${req.card_no}-qr`,
					overwrite: true,
				});

				// 3) create the AasiaSteelCard with real URLs
                let cardData = { ...req.body };
                if (cardData.tableData && typeof cardData.tableData === 'string') {
                    try {
                        cardData.tableData = JSON.parse(cardData.tableData);
                    } catch (e) {
                        console.error('Failed to parse tableData', e);
                    }
                }



				const card = await AasiaSteelCard.create({
					...cardData, 
                    tableData: cardData.tableData, // Explicitly assign tableData 
					count: req.count,
					card_no: req.card_no,
					temp_card_no: req.body.temp_card_no || req.card_no,
					image: imageUrl,
					qr: qrUpload.secure_url,
				});

				res.render("viewAasiaSteelCard", { record: card });
			} catch (err) {
				next(err);
			}
		}
	);

	// EDIT
	router.get("/edit/:card_no", async (req, res, next) => {
		try {
			const record = await AasiaSteelCard.findOne({ card_no: req.params.card_no }).exec();

			if (record) {
				res.render("editAasiaSteelCard", { record: record });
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
				const source = await AasiaSteelCard.findOne({ card_no: req.params.card_no });
				if (!source) return res.status(404).send("Aasia Steel card not found");

				const imageUpload = await cloudinary.uploader.upload(source.image, {
					folder: `aasia-steel-cards/${req.card_no}`,
					public_id: `aasia-steel-card-${req.card_no}`,
					format: "jpg",
					overwrite: true,
					resource_type: "image",
				});

				const viewLink = `${process.env.FRONTEND_URL || "http://localhost:4200"}/aasia-steel-card/view/${req.card_no}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, { width: 200, margin: 1 });
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `aasia-steel-cards/${req.card_no}`,
					public_id: `aasia-steel-card-${req.card_no}-qr`,
					overwrite: true,
				});

				const duplicate = await AasiaSteelCard.create(duplicateRecordData(source, {
					count: req.count,
					card_no: req.card_no,
					temp_card_no: req.card_no,
					tableData: duplicateTableData(source.tableData, req.card_no),
					image: imageUpload.secure_url,
					qr: qrUpload.secure_url,
				}));

				res.redirect(`/aasia-steel-card/edit/${duplicate.card_no}`);
			} catch (err) {
				next(err);
			}
		}
	);

	// VIEW
	router.get("/view/:card_no", async (req, res, next) => {
		try {
			const record = await AasiaSteelCard.findOne({ card_no: req.params.card_no });
			if (!record) return res.render("dataLost");
			res.render("viewAasiaSteelCard", { record });
		} catch (err) {
			next(err);
		}
	});

	// UPDATE
	router.post(
		"/update/:card_no",
		setCardNoFromParam,
		upload,
		async (req, res, next) => {
			try {
				// Check for file upload errors
				if (req.fileError) {
					console.error('File upload error:', req.fileError);
					return res.status(400).json({ 
						error: 'File upload failed', 
						message: req.fileError.message 
					});
				}

				const cn = req.params.card_no;
				const updates = { 
					...req.body, 
					card_no: cn,
					temp_card_no: req.body.temp_card_no || cn 
				};

				if (req.file) updates.image = req.file.path;

				const viewLink = `${process.env.FRONTEND_URL}/aasia-steel-card/view/${cn}`;
				const qrDataUri = await qrcode.toDataURL(viewLink, {
					width: 200,
					margin: 1,
				});
				const qrUpload = await cloudinary.uploader.upload(qrDataUri, {
					folder: `aasia-steel-cards/${cn}`,
					public_id: `aasia-steel-card-${cn}-qr`,
					overwrite: true,
				});
				updates.qr = qrUpload.secure_url;

				// preserve count only, welder_id comes from payload
				const existing = await AasiaSteelCard.findOne({ card_no: cn });
				updates.count = existing.count;

                if (updates.tableData && typeof updates.tableData === 'string') {
                    try {
                        updates.tableData = JSON.parse(updates.tableData);
                    } catch (e) {
                        console.error('Failed to parse tableData', e);
                    }
                }

				// Explicitly ensure tableData is in the updates object
                if (updates.tableData) {
                   // Ensure it is marked as modified if it was an object that we mutated (though here we replaced it)
                }

				await AasiaSteelCard.findOneAndUpdate(
                    { card_no: cn }, 
                    { $set: updates }, // Use $set to be safer
                    { new: true }
                );
				res.redirect(`/aasia-steel-card/view/${cn}`);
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
			await cloudinary.uploader.destroy(`aasia-steel-cards/${cn}/aasia-steel-card-${cn}`, {
				resource_type: "image",
			});
			// destroy the QR
			await cloudinary.uploader.destroy(`aasia-steel-cards/${cn}/aasia-steel-card-${cn}-qr`, {
				resource_type: "image",
			});
			// now delete the (now empty) folder
			await cloudinary.api.delete_folder(`aasia-steel-cards/${cn}`);

			// finally remove the DB record
			await AasiaSteelCard.findOneAndDelete({ card_no: cn });

			res.redirect("/supervisor");
		} catch (err) {
			console.error("Cloudinary delete failed:", err);
			next(err);
		}
	});

	return router;
};
