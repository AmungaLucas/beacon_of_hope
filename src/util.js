// Shared helpers: identifiers, time, crypto, errors, validation, mapping.
import { randomUUID, randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCb);

export const uuid = () => randomUUID();
export const nowIso = () => new Date().toISOString();

export const sha256hex = (value) => createHash('sha256').update(value).digest('hex');

export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

export class ApiError extends Error {
  constructor(status, error, code = '') {
    super(error);
    this.status = status;
    this.error = error;
    this.code = code;
  }
}

export const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

// --- Passwords: salted scrypt ---
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await scrypt(password.normalize('NFKC'), salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$16384$8$1$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export async function verifyPassword(password, stored) {
  try {
    const [scheme, n, r, p, saltHex, hashHex] = String(stored).split('$');
    if (scheme !== 'scrypt') return false;
    const hash = await scrypt(password.normalize('NFKC'), Buffer.from(saltHex, 'hex'), 64, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
    const expected = Buffer.from(hashHex, 'hex');
    return hash.length === expected.length && timingSafeEqual(hash, expected);
  } catch {
    return false;
  }
}

// --- Validation ---
export function isValidEmail(value) {
  return typeof value === 'string' && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

export function cleanText(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.replace(/\r\n/g, '\n').trim();
  return trimmed.slice(0, maxLength);
}

// Register a category in the unified store if it isn't there yet. The
// devotional editor and the WhatsApp group editor both call this on save, so
// a new name typed anywhere appears in every selector afterwards. Matching is
// case-insensitive (the first casing seen wins); SQLite's UNIQUE is
// case-sensitive, so the check lives here rather than in the schema.
export async function ensureCategory(query, exec, raw) {
  const name = cleanText(raw, 60);
  if (!name) return null;
  const rows = await query('SELECT id FROM categories WHERE LOWER(name) = LOWER(?)', [name]);
  if (rows.length) return rows[0].id;
  const id = uuid();
  await exec(
    'INSERT INTO categories (id, name, description, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)',
    [id, name, nowIso(), nowIso()],
  );
  return id;
}

export function isIsoDateTime(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime());
}

export function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// --- Nairobi publication days (Kenya is UTC+3 year-round) ---
const NAIROBI = 'Africa/Nairobi';
const dayFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: NAIROBI, year: 'numeric', month: '2-digit', day: '2-digit' });

export function publicationDay(isoUtc) {
  if (!isoUtc) return null;
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) return null;
  return dayFormatter.format(date);
}

export function nairobiDayBounds(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return null;
  const start = new Date(`${day}T00:00:00+03:00`);
  if (Number.isNaN(start.getTime())) return null;
  const next = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: next.toISOString() };
}

export function utcDateToday() {
  return new Date().toISOString().slice(0, 10);
}

// --- Escape LIKE wildcards ---
export function likePattern(value) {
  return '%' + String(value).replace(/[\\%_]/g, (c) => '\\' + c) + '%';
}

// --- Database row -> API mapping ---
export function devotionalToApi(row) {
  return {
    id: row.id,
    publishAt: row.publish_at ?? null,
    category: row.category,
    bookId: row.book_id,
    chapter: row.chapter,
    verseStart: row.verse_start,
    verseEnd: row.verse_end,
    minutes: row.minutes,
    en: {
      title: row.title_en,
      subtitle: row.subtitle_en,
      reflection: row.reflection_en ?? '',
      application: row.application_en ?? '',
      prayer: row.prayer_en ?? '',
      question: row.question_en ?? '',
    },
    sw: {
      title: row.title_sw,
      subtitle: row.subtitle_sw,
      reflection: row.reflection_sw ?? '',
      application: row.application_sw ?? '',
      prayer: row.prayer_sw ?? '',
      question: row.question_sw ?? '',
    },
  };
}

export function inspirationToApi(row) {
  return {
    id: row.id,
    title: row.title,
    titleSw: row.title_sw,
    description: row.description ?? '',
    descriptionSw: row.description_sw ?? '',
    url: row.url,
    category: row.category,
    status: row.status,
    publishAt: row.publish_at ?? null,
    updatedAt: row.updated_at,
  };
}

export function userToApi(row) {
  return { id: row.id, name: row.name, email: row.email, role: row.role };
}

export function donationToApi(row) {
  return {
    id: row.id,
    amount: Math.round(row.amount_cents / 100),
    currency: row.currency,
    method: row.method,
    status: row.status,
    reference: row.reference ?? null,
    failureReason: row.failure_reason ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// TikTok URL validation (same rule as the shared mobile library).
export function getTikTokVideoId(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== 'https:' ||
      !['www.tiktok.com', 'tiktok.com'].includes(url.hostname) ||
      url.port ||
      url.username ||
      url.password
    )
      return null;
    return url.pathname.match(/^\/@[\w.-]+\/video\/(\d{15,25})\/?$/)?.[1] ?? null;
  } catch {
    return null;
  }
}
