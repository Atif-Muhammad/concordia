const { authMiddleware } = require('./auth');

/**
 * Every /api route needs a signed-in user, except the few below. Route files may still add their own
 * authMiddleware and permission checks; this guard makes sure a route that forgets them is not left open.
 *
 * Public on purpose:
 *   POST /api/auth/login, /api/auth/refresh-tokens, /api/auth/logout  signing in and out
 *   GET  /api/health                                                  uptime check
 *   GET  /api/student/verify/:id                                      ID card QR check (card details only)
 * Student photos (/profile, /api/profile, /uploads) are served before this guard, because the QR page shows them.
 */
const PUBLIC_API = [
  { method: 'POST', path: /^\/api\/auth\/(login|refresh-tokens|logout)\/?$/ },
  { method: 'GET', path: /^\/api\/health\/?$/ },
  { method: 'GET', path: /^\/api\/student\/verify\/[^/]+\/?$/ },
];

function isPublicApi(method, url) {
  const path = String(url || '').split('?')[0];
  return PUBLIC_API.some(r => r.method === String(method).toUpperCase() && r.path.test(path));
}

function requireLogin(req, res, next) {
  if (req.method === 'OPTIONS') return next(); // CORS preflight carries no credentials
  if (isPublicApi(req.method, req.originalUrl || req.url)) return next();
  return authMiddleware(req, res, next);
}

module.exports = { requireLogin, isPublicApi };
