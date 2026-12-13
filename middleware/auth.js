// Authentication / authorization helpers shared by every router.
const { verify } = require('./jwt');

// Populates req.auth (and the legacy req.session mirror used by some routes/views).
function authContext(req, res, next) {
  const token = req.cookies && req.cookies['ateco-token'];
  req.auth = token ? verify(token) : null;
  if (req.auth && req.session) {
    req.session.user = req.auth.role;
    req.session.userId = req.auth.userId;
    req.session.userName = req.auth.name;
    req.session.userEmail = req.auth.email;
  }
  res.locals.auth = req.auth;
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
