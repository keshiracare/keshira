// api/_auth.js
// Shared CORS and Admin Authentication helper for serverless APIs
import crypto from 'crypto';

export function setCorsHeaders(req, res, methods = 'GET, POST, PUT, DELETE, OPTIONS') {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', methods);
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-admin-token');
}

export function isAdminAuthenticated(req) {
  const adminSecret = process.env.ADMIN_API_SECRET || process.env.VITE_ADMIN_PASSCODE || 'admin123';
  const authHeader = req.headers['authorization'] || '';
  const tokenHeader = req.headers['x-admin-token'] || '';

  const providedToken = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : String(tokenHeader).trim();

  if (!providedToken || !adminSecret) return false;

  const a = Buffer.from(providedToken, 'utf8');
  const b = Buffer.from(adminSecret, 'utf8');
  if (a.length !== b.length) return false;

  return crypto.timingSafeEqual(a, b);
}
