require("./config"); // loads .env and validates secrets
const createError = require("http-errors");
const express = require("express");
const path = require("path");
const cookieParser = require("cookie-parser");
const logger = require("morgan");
const mongoose = require("mongoose");
const helmet = require("helmet");
const { authContext } = require("./middleware/auth");

// ––– Cloudinary & Multer setupss –––
const cloudinary = require("cloudinary").v2;
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const multer = require("multer");

// Validate Cloudinary configuration
if (!process.env.CLOUDINARY_CLOUD_NAME || !process.env.CLOUDINARY_API_KEY || !process.env.CLOUDINARY_API_SECRET) {
	console.error('Missing Cloudinary environment variables. Please check your .env file.');
	console.error('Required: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET');
}

cloudinary.config({
	cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
	api_key: process.env.CLOUDINARY_API_KEY,
	api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Test Cloudinary connection
cloudinary.api.ping()
	.then(() => console.log('Cloudinary connection successful'))
	.catch(err => console.error('Cloudinary connection failed:', err));

// --- certificates storage+upload ---
const certStorage = new CloudinaryStorage({
	cloudinary,
	params: async (req) => {
		try {
			// For certificate insertion, certificateNo should be set by computeCertNo middleware
			// For certificate updates, it comes from the URL parameter
			const certificateNo = req.certificateNo || req.params?.certificateNo || 'temp';
			
			if (!certificateNo || certificateNo === 'temp') {

			}
			
			return {
				folder: `certificates/${certificateNo}`,
				public_id: `cert-${certificateNo}`,
				format: "jpg",
				overwrite: true,
				resource_type: "image",
			};
		} catch (error) {
			console.error('Error in Cloudinary storage params:', error);
			// Return a fallback configuration instead of throwing
			return {
				folder: 'certificates/temp',
				public_id: `cert-temp-${Date.now()}`,
				format: "jpg",
				overwrite: true,
				resource_type: "image",
			};
		}
	},
});

// Create a custom upload middleware with error handling
const createUploadMiddleware = () => {
	const upload = multer({ 
		storage: certStorage,
		fileFilter: (req, file, cb) => {

			if (file.mimetype.startsWith('image/')) {
				cb(null, true);
			} else {
				cb(new Error('Only image files are allowed'), false);
			}
		},
		limits: {
			fileSize: 5 * 1024 * 1024 // 5MB limit
		}
	});

	// Return a middleware that handles errors
	return (req, res, next) => {
		upload.single('profile')(req, res, (err) => {
			if (err) {
				console.error('Upload error:', err);
				req.fileError = err;
				// Don't call next(err) here, let the route handle it
			}
			next();
		});
	};
};

const uploadCert = createUploadMiddleware();

// Shared upload restrictions: images only, 5 MB max.
const imageOnlyUpload = (storage) => multer({
	storage,
	fileFilter: (req, file, cb) => {
		if (file.mimetype.startsWith('image/')) cb(null, true);
		else cb(new Error('Only image files are allowed'), false);
	},
	limits: { fileSize: 5 * 1024 * 1024 }
});

// --- cards storage+upload ---
const cardStorage = new CloudinaryStorage({
	cloudinary,
	params: async (req, file) => ({
		folder: `cards/${req.card_no}`,
		public_id: `card-${req.card_no}`,
		format: "jpg",
		overwrite: true,
		resource_type: "image",
	}),
});
const uploadCard = imageOnlyUpload(cardStorage);

// --- operator storage+upload ---
const operatorStorage = new CloudinaryStorage({
	cloudinary,
	params: async (req, file) => ({
		folder: `operators/${req.operatorNo || req.params?.operatorNo || 'temp'}`,
		public_id: `operator-${req.operatorNo || req.params?.operatorNo || 'temp'}`,
		format: "jpg",
		overwrite: true,
		resource_type: "image",
	}),
});
const uploadOperator = imageOnlyUpload(operatorStorage);

// --- aasia steel card storage+upload ---
const aasiaSteelCardStorage = new CloudinaryStorage({
	cloudinary,
	params: async (req, file) => {
		try {
			// For aasia steel card insertion, card_no should be set by computeCardNo middleware
			// For aasia steel card updates, it comes from the URL parameter
			const cardNo = req.card_no || req.params?.card_no || 'temp';
			
			if (!cardNo || cardNo === 'temp') {

			}
			
			return {
				folder: `aasia-steel-cards/${cardNo}`,
				public_id: `aasia-steel-card-${cardNo}`,
				format: "jpg",
				overwrite: true,
				resource_type: "image",
			};
		} catch (error) {
			console.error('Error in Aasia Steel Card Cloudinary storage params:', error);
			// Return a fallback configuration instead of throwing
			return {
				folder: 'aasia-steel-cards/temp',
				public_id: `aasia-steel-card-temp-${Date.now()}`,
				format: "jpg",
				overwrite: true,
				resource_type: "image",
			};
		}
	},
});

// Create a custom upload middleware with error handling for Aasia Steel Cards
const createAasiaSteelCardUploadMiddleware = () => {
	const upload = multer({ 
		storage: aasiaSteelCardStorage,
		fileFilter: (req, file, cb) => {

			if (file.mimetype.startsWith('image/')) {
				cb(null, true);
			} else {
				cb(new Error('Only image files are allowed'), false);
			}
		},
		limits: {
			fileSize: 5 * 1024 * 1024 // 5MB limit
		}
	});

	// Return a middleware that handles errors
	return (req, res, next) => {
		upload.single('card')(req, res, (err) => {
			if (err) {
				console.error('Aasia Steel Card upload error:', err);
				req.fileError = err;
				// Don't call next(err) here, let the route handle it
			}
			next();
		});
	};
};

const uploadAasiaSteelCard = createAasiaSteelCardUploadMiddleware();

// ––– Express app setup –––
const app = express();

app.set("trust proxy", 1);
app.set("views", path.join(__dirname, "views"));
app.set("view engine", "ejs");

// Security headers. CSP is off for now: the EJS views rely on inline scripts/styles and CDN assets.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(logger(process.env.NODE_ENV === "production" ? "combined" : "dev"));
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(cookieParser());

// Static files first, so asset requests never trigger an authentication lookup.
app.use(express.static(path.join(__dirname, "public")));

// Hosted MCP endpoint + OAuth for assistants that cannot run a local program (ChatGPT). Off unless enabled.
// It authenticates with its own Bearer tokens, so it is mounted before the cookie-based authContext.
if (process.env.MCP_HTTP_ENABLED === "true") {
	if (!process.env.FRONTEND_URL) { console.error("MCP_HTTP_ENABLED needs FRONTEND_URL (the public https address of this app)."); process.exit(1); }
	const { createMcpHttp } = require("./mcp/http");
	app.use(createMcpHttp({ baseUrl: new URL(process.env.FRONTEND_URL).origin, enableWrites: process.env.MCP_HTTP_ENABLE_WRITES === "true" }));
	console.log("Hosted MCP endpoint enabled at /mcp" + (process.env.MCP_HTTP_ENABLE_WRITES === "true" ? " (writes allowed with explicit approval)" : " (read-only)"));
}

// Authorization is based on the signed JWT cookie (see middleware/auth.js); there is no server-side session.
app.use(authContext);

// health check endpoint for deployment and monitoring
app.get("/healthz", (req, res) => {
	res.status(200).send("ok");
});

// ––– Your routers –––
const indexRouter = require("./routes/index");
const usersRouter = require("./routes/users");
const reportRouter = require("./routes/report");
// note: we'll inject `upload` into the certificate router
const certificateRouter = require("./routes/certificate")(uploadCert);
const cardRouter = require("./routes/card")(uploadCard);
const operatorRouter = require("./routes/operator")(uploadOperator);
const aasiaSteelCardRouter = require("./routes/aasia-steel-card")(uploadAasiaSteelCard);
const apiRouter = require("./routes/api");

app.use("/", indexRouter);
app.use("/users", usersRouter);
app.use("/report", reportRouter);
app.use("/certificate", certificateRouter);
app.use("/card", cardRouter);
app.use("/operator", operatorRouter);
app.use("/aasia-steel-card", aasiaSteelCardRouter);
app.use("/api", apiRouter);

// catch 404
app.use(function (req, res, next) {
	next(createError(404));
});

// error handler middleware
app.use(function (err, req, res, next) {
	// set locals, only providing error in development
	res.locals.message = err.message;
	res.locals.error = req.app.get('env') === 'development' ? err : {};

	// log the error
	console.error('Error:', err);

	// render the error page
	res.status(err.status || 500);
	res.render('error');
});

// connect to Mongo and start server
if (!process.env.DB) {
	console.error('Missing MongoDB connection string. Please check your .env file.');
	console.error('Required: DB (MongoDB connection string)');
	process.exit(1);
}

console.log("Connecting to MongoDB...");
mongoose
	.connect(process.env.DB)
	.then(() => {
		console.log("Connected to MongoDB");
		// Try to start server with better error handling
		const startServer = (port) => {
			app.listen(port, () => {
				console.log(`Server running on port ${port}`);
			}).on('error', (err) => {
				if (err.code === 'EADDRINUSE') {
					console.log(`Port ${port} is busy, trying port ${port + 1}...`);
					startServer(port + 1);
				} else {
					console.error('Server error:', err);
				}
			});
		};
		
		const port = process.env.PORT || 4200;
		startServer(port);
	})
	.catch((err) => {
		console.error('MongoDB connection failed:', err);
		process.exit(1);
	});

module.exports = app;
