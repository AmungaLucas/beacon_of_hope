// Authentication and authorization.
// Mobile (Expo Go) sends 'Authorization: Bearer <token>'. The admin studio uses
// an HttpOnly cookie. Both resolve to the same server-side session record.
import { Router } from 'express';
import { query, exec, tx } from './db.js';
import { config } from './config.js';
import {
  ApiError,
  asyncHandler,
  cleanText,
  hashPassword,
  isValidEmail,
  nowIso,
  randomToken,
  sha256hex,
  uuid,
  userToApi,
  verifyPassword,
} from './util.js';

const COOKIE_NAME = 'beacon_session';

// --- In-memory rate limiting (single-process Passenger deployment) ---
const buckets = new Map();
const WINDOW_MS = 5 * 60 * 1000;

function hit(key, limit) {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || entry.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + WINDOW_MS });
    return true;
  }
  entry.count += 1;
  return entry.count <= limit;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets) if (entry.resetAt <= now) buckets.delete(key);
}, 60_000).unref();

export function requestLimiter(limit = 400) {
  return (req, res, next) => {
    if (!hit(`req:${req.ip}`, limit))
      return next(new ApiError(429, 'Too many requests. Please slow down and try again shortly.', 'RATE_LIMITED'));
    next();
  };
}

const loginFailures = new Map();

function recordLoginFailure(ip, email) {
  const key = `${ip}|${email.toLowerCase()}`;
  const now = Date.now();
  const entry = loginFailures.get(key);
  if (!entry || entry.resetAt <= now) loginFailures.set(key, { count: 1, resetAt: now + 15 * 60_000 });
  else entry.count += 1;
}

function loginBlocked(ip, email) {
  const key = `${ip}|${email.toLowerCase()}`;
  const entry = loginFailures.get(key);
  return Boolean(entry && entry.resetAt > Date.now() && entry.count >= 8);
}

// --- Sessions ---
export async function issueSession(userId) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + config.sessionDays * 24 * 60 * 60 * 1000).toISOString();
  await exec('INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)', [
    uuid(),
    userId,
    sha256hex(token),
    expires,
    nowIso(),
  ]);
  return token;
}

async function userForToken(token) {
  if (!token || token.length > 512) return null;
  const rows = await query(
    `SELECT users.id, users.name, users.email, users.role
       FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > ?`,
    [sha256hex(token), nowIso()],
  );
  return rows[0] ?? null;
}

function bearerToken(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : '';
}

function cookieToken(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === COOKIE_NAME) return decodeURIComponent(rest.join('='));
  }
  return '';
}

export async function attachUser(req, _res, next) {
  try {
    req.user = null;
    const token = bearerToken(req) || cookieToken(req);
    if (token) req.user = await userForToken(token);
    next();
  } catch (error) {
    next(error);
  }
}

export function requireAuth(req, _res, next) {
  if (!req.user)
    return next(new ApiError(401, 'Please sign in to continue.', 'AUTH_REQUIRED'));
  next();
}

export function requireRole(level) {
  const rank = { user: 0, editor: 1, admin: 2 };
  return (req, _res, next) => {
    if (!req.user)
      return next(new ApiError(401, 'Please sign in to continue.', 'AUTH_REQUIRED'));
    if ((rank[req.user.role] ?? 0) < rank[level])
      return next(new ApiError(403, 'Your account does not have permission for this action.', 'FORBIDDEN'));
    next();
  };
}

function setSessionCookie(res, token) {
  const secure = config.cookieSecure === 'true' || (config.cookieSecure === 'auto' && config.appUrl.startsWith('https:'));
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${config.sessionDays * 24 * 60 * 60}${secure ? '; Secure' : ''}`,
  );
}

function clearSessionCookie(res) {
  const secure = config.cookieSecure === 'true' || (config.cookieSecure === 'auto' && config.appUrl.startsWith('https:'));
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
}

async function endSession(req) {
  const token = bearerToken(req) || cookieToken(req);
  if (!token) return;
  await exec('DELETE FROM sessions WHERE token_hash = ?', [sha256hex(token)]);
}

// --- Routes ---
export const authRouter = Router();

authRouter.post(
  '/auth/register',
  asyncHandler(async (req, res) => {
    if (!hit(`register:${req.ip}`, config.rate.registerPerWindow))
      throw new ApiError(429, 'Too many sign-up attempts. Please try again later.', 'RATE_LIMITED');
    const name = cleanText(req.body?.name, 80);
    const email = cleanText(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!name) throw new ApiError(400, 'Please enter your name.', 'NAME_REQUIRED');
    if (!isValidEmail(email)) throw new ApiError(400, 'Please enter a valid email address.', 'EMAIL_INVALID');
    if (password.length < 8 || password.length > 128)
      throw new ApiError(400, 'Use a password of at least 8 characters.', 'PASSWORD_WEAK');

    const existing = await query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length)
      throw new ApiError(409, 'An account with this email already exists. Try signing in instead.', 'EMAIL_TAKEN');

    const user = { id: uuid(), name, email, role: 'user' };
    const passwordHash = await hashPassword(password);
    const now = nowIso();
    await exec(
      'INSERT INTO users (id, name, email, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [user.id, user.name, user.email, passwordHash, user.role, now, now],
    );
    const token = await issueSession(user.id);
    setSessionCookie(res, token);
    res.status(201).json({ user, token });
  }),
);

authRouter.post(
  '/auth/login',
  asyncHandler(async (req, res) => {
    const email = cleanText(req.body?.email, 254).toLowerCase();
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (loginBlocked(req.ip, email))
      throw new ApiError(429, 'Too many sign-in attempts. Please wait a few minutes and try again.', 'LOGIN_LIMITED');
    const rows = await query('SELECT * FROM users WHERE email = ?', [email]);
    const record = rows[0];
    const ok = record ? await verifyPassword(password, record.password_hash) : false;
    if (!ok) {
      recordLoginFailure(req.ip, email || 'unknown');
      throw new ApiError(401, 'The email or password is not correct.', 'INVALID_CREDENTIALS');
    }
    const token = await issueSession(record.id);
    setSessionCookie(res, token);
    res.json({ user: userToApi(record), token });
  }),
);

authRouter.post(
  '/auth/logout',
  asyncHandler(async (req, res) => {
    await endSession(req);
    clearSessionCookie(res);
    res.status(204).end();
  }),
);

authRouter.get(
  '/auth/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(userToApi(req.user));
  }),
);

// Account deletion: the Play Store requires a self-service path for any app
// that offers account creation. The member's words, moods, streaks, journal,
// notes and AI usage are erased with the account; donation rows stay (finance
// keeps the payment trail) but lose their link to this person. Sessions die
// with the account, so every signed-in device is signed out at once.
authRouter.delete(
  '/auth/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const userId = req.user.id;
    await tx(async (api) => {
      await api.exec('DELETE FROM verse_thought_likes WHERE user_id = ?', [userId]);
      await api.exec(
        'DELETE FROM verse_thought_likes WHERE thought_id IN (SELECT id FROM verse_thoughts WHERE user_id = ?)',
        [userId],
      );
      await api.exec('DELETE FROM verse_thought_reports WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM verse_thoughts WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM mood_entries WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM journal_entries WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM journey_completions WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM grace_uses WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM notes WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM ai_free_uses WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM ai_usage WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM ai_entitlements WHERE user_id = ?', [userId]);
      await api.exec('UPDATE donations SET user_id = NULL WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM sessions WHERE user_id = ?', [userId]);
      await api.exec('DELETE FROM users WHERE id = ?', [userId]);
    });
    clearSessionCookie(res);
    res.json({ status: 'deleted' });
  }),
);
