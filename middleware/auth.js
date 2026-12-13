// Authentication / authorization helpers shared by every router.
const { verify } = require('./jwt');
const User = require('../models/userModel');

// Populates req.auth from the signed cookie. Tokens issued by the login route carry the user's
// tokenVersion (`tv`); it is checked against the database, so bumping it (or deleting/demoting the
// user) signs them out immediately. Fails closed: any lookup problem means "not logged in".
async function authContext(req, res, next) {
  const token = req.cookies && req.cookies['ateco-token'];
  let auth = token ? verify(token) : null;
  if (auth && typeof auth.tv === 'number') {
    try {
      const user = await User.findById(auth.sub).select('tokenVersion user_role').lean();
      if (!user || (user.tokenVersion || 0) !== auth.tv || user.user_role !== auth.role) auth = null;
    } catch (err) {
      auth = null;
    }
  }
  req.auth = auth;
  res.locals.auth = auth;
  next();
}

// Browsers navigating by GET get sent to the login page; everything else gets a status code.
function deny(req, res, status) {
  if (status === 401 && req.method === 'GET' && req.accepts(['html', 'json']) === 'html') {
    return res.redirect('/');
  }
  const message = status === 401 ? 'Authentication required' : 'Insufficient permissions';
  return res.status(status).json({ error: message });
}

const requireAuth = (req, res, next) => (req.auth ? next() : deny(req, res, 401));

const requireRole = (...roles) => (req, res, next) => {
  if (!req.auth) return deny(req, res, 401);
  if (!roles.includes(req.auth.role)) return deny(req, res, 403);
  return next();
};

// The only anonymous routes in the app: QR-code verification pages (GET /view/... and /view-aws/...).
const isPublicView = req => req.method === 'GET' && /^\/view(-aws)?\/[^/]+\/?$/.test(req.path);

// Router-level gate: public view pages pass, everything else needs one of the given roles.
const gate = (...roles) => {
  const check = requireRole(...roles);
  return (req, res, next) => (isPublicView(req) ? next() : check(req, res, next));
};

module.exports = { authContext, requireAuth, requireRole, gate, isPublicView };
