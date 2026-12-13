// Small adapters between Express and the service layer.
const { gate } = require('../middleware/auth');

// Who is acting, in the shape the services expect (also used for the audit log).
const ctxOf = (req) => ({
	actor: { userId: req.auth.userId, name: req.auth.name, role: req.auth.role },
	via: 'web',
});

const isSupervisor = (req) => Boolean(req.auth && req.auth.role === 'supervisor');

// Reserve the record number BEFORE the upload middleware runs: Cloudinary folders are named after it.
// The identifiers are also copied onto `req` because the multer storage config in app.js reads them from there.
const assignNumbers = (service) => async (req, res, next) => {
	try {
		req.ids = await service.allocate();
		Object.assign(req, req.ids);
		next();
	} catch (err) {
		next(err);
	}
};

const SUPERVISOR_GATE = gate('supervisor'); // everything except the public QR view pages

module.exports = { ctxOf, isSupervisor, assignNumbers, SUPERVISOR_GATE };
