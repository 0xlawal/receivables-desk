import crypto from 'node:crypto';
import { getDb, audit, nowIso } from './db.js';

export const ROLES = ['admin', 'finance_reviewer', 'finance_operator', 'sales_readonly', 'auditor'];
const WRITE_ROLES = new Set(['admin', 'finance_reviewer', 'finance_operator']);
const REVIEW_ROLES = new Set(['admin', 'finance_reviewer']);

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
}

export async function createSession(userId) {
  const db = await getDb();
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + 12 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19);
  await db.run('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?,?,?)',
    [crypto.createHash('sha256').update(token).digest('hex'), userId, expires]);
  return token;
}

export async function userFromRequest(req) {
  const token = (req.cookies || {})[ 'rd_session'];
  if (!token) return null;
  const db = await getDb();
  const row = await db.get(
    `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND u.active = 1`,
    [crypto.createHash('sha256').update(token).digest('hex')]
  );
  if (!row) return null;
  if (row.expires_at < nowIso()) return null;
  return row;
}

export async function requireAuth(req, res, next) {
  try {
    const user = await userFromRequest(req);
    if (!user) return res.status(401).json({ error: 'Sign in to continue.' });
    req.user = user;
    req.orgId = user.org_id;
    next();
  } catch (e) {
    next(e);
  }
}

export function requireWrite(req, res, next) {
  if (!WRITE_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Your role has read-only access.' });
  }
  next();
}

export function requireReviewer(req, res, next) {
  if (!REVIEW_ROLES.has(req.user.role)) {
    return res.status(403).json({ error: 'Only a finance reviewer or administrator can approve this.' });
  }
  next();
}

export function setSessionCookie(res, token) {
  // Cross-origin deployments (Vercel SPA + Render API) need SameSite=None;
  // same-origin keeps the stricter Lax. Secure is required for None.
  const crossOrigin = !!(process.env.CORS_ORIGIN && process.env.CORS_ORIGIN.trim());
  res.cookie('rd_session', token, {
    httpOnly: true,
    sameSite: crossOrigin ? 'none' : 'lax',
    secure: crossOrigin ? true : process.env.SECURE_COOKIES === '1',
    maxAge: 12 * 3600 * 1000,
  });
}