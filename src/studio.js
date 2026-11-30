// Studio endpoints for the admin dashboard (next milestone's frontend).
// Role model: readers ('user'), editors, administrators. Editors save drafts and
// submit them for review; administrators approve, publish, schedule, update
// published work, manage roles, AI entitlements, and finance reports. Role
// changes and entitlement adjustments are audited.
import { Router } from 'express';
import { exec, query } from './db.js';
import { config } from './config.js';
import { requireRole } from './auth.js';
import {
  ApiError,
  asyncHandler,
  cleanText,
  clampInt,
  devotionalToApi,
  donationToApi,
  getTikTokVideoId,
  isIsoDateTime,
  likePattern,
  nowIso,
  uuid,
} from './util.js';

export const studioRouter = Router();

studioRouter.use(requireRole('editor'));

const DEVOTIONAL_TEXT_FIELDS = [
  ['title', 200], ['subtitle', 300], ['reflection', 20000],
  ['application', 20000], ['prayer', 5000], ['question', 2000],
];

function readDevotionalPayload(body) {
  const out = {};
  for (const [field, max] of DEVOTIONAL_TEXT_FIELDS) {
    out[`${field}_en`] = cleanText(body?.en?.[field], max);
    out[`${field}_sw`] = cleanText(body?.sw?.[field], max);
  }
  const numbers = {
    book_id: clampInt(body?.bookId, 1, 66, 19),
    chapter: clampInt(body?.chapter, 1, 150, 23),
    verse_start: clampInt(body?.verseStart, 1, 176, 1),
    verse_end: clampInt(body?.verseEnd, 1, 176, 6),
    minutes: clampInt(body?.minutes, 1, 120, 5),
  };
  if (numbers.verse_end < numbers.verse_start) numbers.verse_end = numbers.verse_start;
  return { text: out, numbers, category: cleanText(body?.category, 60) };
}

async function audit(actorId, action, target, details) {
  await exec('INSERT INTO audit_log (id, actor_id, action, target, details, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
    uuid(),
    actorId,
    action,
    target,
    details ? JSON.stringify(details).slice(0, 2000) : null,
    nowIso(),
  ]);
}

function canEditDevotional(user, row) {
  if (user.role === 'admin') return true;
  return row.status === 'draft' && row.created_by === user.id;
}

// --- Devotionals management ---
studioRouter.get(
  '/devotionals',
  asyncHandler(async (req, res) => {
    const conditions = [];
    const params = [];
    const status = cleanText(req.query.status, 16);
    if (['draft', 'review', 'published'].includes(status)) {
      conditions.push('status = ?');
      params.push(status);
    }
    const q = cleanText(req.query.q, 100);
    if (q) {
      const pattern = likePattern(q);
      conditions.push('(title_en LIKE ? ESCAPE \'\\\' OR title_sw LIKE ? ESCAPE \'\\\')');
      params.push(pattern, pattern);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = clampInt(req.query.page, 1, 10000, 1);
    const limit = clampInt(req.query.limit, 1, 100, 25);
    const offset = (page - 1) * limit;
    const totalRows = await query(`SELECT COUNT(*) AS total FROM devotionals ${where}`, params);
    const rows = await query(
      `SELECT * FROM devotionals ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json({
      items: rows.map((row) => ({ ...devotionalToApi(row), status: row.status })),
      page,
      limit,
      total: totalRows[0]?.total ?? 0,
      hasMore: offset + rows.length < (totalRows[0]?.total ?? 0),
    });
  }),
);

studioRouter.get(
  '/devotionals/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    res.json(devotionalToApi(rows[0]));
  }),
);

studioRouter.post(
  '/devotionals',
  asyncHandler(async (req, res) => {
    const { text, numbers, category } = readDevotionalPayload(req.body);
    if (!text.title_en) throw new ApiError(400, 'Give the reading an English title.', 'TITLE_REQUIRED');
    const id = uuid();
    const now = nowIso();
    const values = {
      id,
      category,
      ...numbers,
      title_en: text.title_en, subtitle_en: text.subtitle_en, reflection_en: text.reflection_en,
      application_en: text.application_en, prayer_en: text.prayer_en, question_en: text.question_en,
      title_sw: text.title_sw, subtitle_sw: text.subtitle_sw, reflection_sw: text.reflection_sw,
      application_sw: text.application_sw, prayer_sw: text.prayer_sw, question_sw: text.question_sw,
      status: 'draft',
      publish_at: null,
      created_by: req.user.id,
      created_at: now,
      updated_at: now,
    };
    await exec(
      `INSERT INTO devotionals (id, category, book_id, chapter, verse_start, verse_end, minutes,
        title_en, subtitle_en, reflection_en, application_en, prayer_en, question_en,
        title_sw, subtitle_sw, reflection_sw, application_sw, prayer_sw, question_sw,
        status, publish_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [values.id, values.category, values.book_id, values.chapter, values.verse_start, values.verse_end, values.minutes,
        values.title_en, values.subtitle_en, values.reflection_en, values.application_en, values.prayer_en, values.question_en,
        values.title_sw, values.subtitle_sw, values.reflection_sw, values.application_sw, values.prayer_sw, values.question_sw,
        values.status, values.publish_at, values.created_by, values.created_at, values.updated_at],
    );
    res.status(201).json({ ...devotionalToApi(values), status: values.status });
  }),
);

studioRouter.put(
  '/devotionals/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    const record = rows[0];
    if (!record) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    if (!canEditDevotional(req.user, record))
      throw new ApiError(403, 'Editors can only change their own drafts. Published work is managed by administrators.', 'FORBIDDEN');
    const { text, numbers, category } = readDevotionalPayload(req.body);
    if (!text.title_en) throw new ApiError(400, 'Give the reading an English title.', 'TITLE_REQUIRED');
    const publishAt =
      req.user.role === 'admin' && isIsoDateTime(req.body?.publishAt)
        ? new Date(req.body.publishAt).toISOString()
        : record.publish_at;
    const status =
      req.user.role === 'admin' && ['draft', 'review', 'published'].includes(req.body?.status)
        ? req.body.status
        : record.status;
    await exec(
      `UPDATE devotionals SET category = ?, book_id = ?, chapter = ?, verse_start = ?, verse_end = ?, minutes = ?,
        title_en = ?, subtitle_en = ?, reflection_en = ?, application_en = ?, prayer_en = ?, question_en = ?,
        title_sw = ?, subtitle_sw = ?, reflection_sw = ?, application_sw = ?, prayer_sw = ?, question_sw = ?,
        status = ?, publish_at = ?, updated_at = ? WHERE id = ?`,
      [category, numbers.book_id, numbers.chapter, numbers.verse_start, numbers.verse_end, numbers.minutes,
        text.title_en, text.subtitle_en, text.reflection_en, text.application_en, text.prayer_en, text.question_en,
        text.title_sw, text.subtitle_sw, text.reflection_sw, text.application_sw, text.prayer_sw, text.question_sw,
        status, publishAt, nowIso(), record.id],
    );
    const updated = await query('SELECT * FROM devotionals WHERE id = ?', [record.id]);
    res.json({ ...devotionalToApi(updated[0]), status: updated[0].status });
  }),
);

studioRouter.post(
  '/devotionals/:id/submit',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    const record = rows[0];
    if (!record) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    const owner = req.user.role === 'admin' || record.created_by === req.user.id;
    if (!owner || record.status !== 'draft')
      throw new ApiError(409, 'Only your own drafts can be submitted for review.', 'STATE_INVALID');
    await exec('UPDATE devotionals SET status = ?, updated_at = ? WHERE id = ?', ['review', nowIso(), record.id]);
    res.json({ ok: true, status: 'review' });
  }),
);

studioRouter.post(
  '/devotionals/:id/publish',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    const record = rows[0];
    if (!record) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    if (!isIsoDateTime(req.body?.publishAt))
      throw new ApiError(400, 'Provide the publication time as a date and time.', 'PUBLISH_AT_REQUIRED');
    const publishAt = new Date(req.body.publishAt).toISOString();
    await exec(
      'UPDATE devotionals SET status = ?, publish_at = ?, reviewed_by = ?, published_by = ?, updated_at = ? WHERE id = ?',
      ['published', publishAt, req.user.id, req.user.id, nowIso(), record.id],
    );
    await audit(req.user.id, 'devotional.publish', record.id, { publishAt });
    res.json({ ok: true, status: 'published', publishAt });
  }),
);

studioRouter.post(
  '/devotionals/:id/unpublish',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    await exec(
      'UPDATE devotionals SET status = ?, publish_at = NULL, updated_at = ? WHERE id = ?',
      ['draft', nowIso(), req.params.id],
    );
    await audit(req.user.id, 'devotional.unpublish', req.params.id);
    res.json({ ok: true, status: 'draft' });
  }),
);

// --- Inspirations management ---
studioRouter.get(
  '/inspirations',
  asyncHandler(async (req, res) => {
    const page = clampInt(req.query.page, 1, 10000, 1);
    const limit = clampInt(req.query.limit, 1, 100, 25);
    const offset = (page - 1) * limit;
    const status = cleanText(req.query.status, 16);
    const where = ['draft', 'review', 'published'].includes(status) ? 'WHERE status = ?' : '';
    const params = ['draft', 'review', 'published'].includes(status) ? [status] : [];
    const totalRows = await query(`SELECT COUNT(*) AS total FROM inspirations ${where}`, params);
    const rows = await query(
      `SELECT * FROM inspirations ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset],
    );
    res.json({
      items: rows.map((row) => ({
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
      })),
      page,
      limit,
      total: totalRows[0]?.total ?? 0,
      hasMore: offset + rows.length < (totalRows[0]?.total ?? 0),
    });
  }),
);

function readInspirationPayload(body) {
  const title = cleanText(body?.title, 200);
  const titleSw = cleanText(body?.titleSw, 200);
  const description = cleanText(body?.description, 1000);
  const descriptionSw = cleanText(body?.descriptionSw, 1000);
  const url = cleanText(body?.url, 500);
  const category = cleanText(body?.category, 60);
  if (!title) throw new ApiError(400, 'Give the inspiration an English title.', 'TITLE_REQUIRED');
  if (!getTikTokVideoId(url))
    throw new ApiError(400, 'Use the full https://www.tiktok.com/@name/video/NUMBER link of the video.', 'URL_INVALID');
  return { title, titleSw, description, descriptionSw, url, category };
}

studioRouter.post(
  '/inspirations',
  asyncHandler(async (req, res) => {
    const payload = readInspirationPayload(req.body);
    const id = uuid();
    const now = nowIso();
    await exec(
      `INSERT INTO inspirations (id, title, title_sw, description, description_sw, url, category, status, publish_at, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', NULL, ?, ?, ?)`,
      [id, payload.title, payload.titleSw, payload.description, payload.descriptionSw, payload.url, payload.category,
        req.user.id, now, now],
    );
    res.status(201).json({ ok: true, id });
  }),
);

studioRouter.put(
  '/inspirations/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM inspirations WHERE id = ?', [req.params.id]);
    const record = rows[0];
    if (!record) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
    if (req.user.role !== 'admin' && (record.status !== 'draft' || record.created_by !== req.user.id))
      throw new ApiError(403, 'Editors can only change their own drafts.', 'FORBIDDEN');
    const payload = readInspirationPayload(req.body);
    await exec(
      `UPDATE inspirations SET title = ?, title_sw = ?, description = ?, description_sw = ?, url = ?, category = ?, updated_at = ? WHERE id = ?`,
      [payload.title, payload.titleSw, payload.description, payload.descriptionSw, payload.url, payload.category, nowIso(), record.id],
    );
    res.json({ ok: true });
  }),
);

studioRouter.post(
  '/inspirations/:id/submit',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM inspirations WHERE id = ?', [req.params.id]);
    const record = rows[0];
    if (!record) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
    const owner = req.user.role === 'admin' || record.created_by === req.user.id;
    if (!owner || record.status !== 'draft')
      throw new ApiError(409, 'Only your own drafts can be submitted for review.', 'STATE_INVALID');
    await exec('UPDATE inspirations SET status = ?, updated_at = ? WHERE id = ?', ['review', nowIso(), record.id]);
    res.json({ ok: true, status: 'review' });
  }),
);

studioRouter.post(
  '/inspirations/:id/publish',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM inspirations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
    if (!isIsoDateTime(req.body?.publishAt))
      throw new ApiError(400, 'Provide the publication time as a date and time.', 'PUBLISH_AT_REQUIRED');
    const publishAt = new Date(req.body.publishAt).toISOString();
    await exec(
      'UPDATE inspirations SET status = ?, publish_at = ?, updated_at = ? WHERE id = ?',
      ['published', publishAt, nowIso(), req.params.id],
    );
    await audit(req.user.id, 'inspiration.publish', req.params.id, { publishAt });
    res.json({ ok: true, status: 'published', publishAt });
  }),
);

studioRouter.delete(
  '/inspirations/:id',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const result = await exec('DELETE FROM inspirations WHERE id = ?', [req.params.id]);
    if (!result.changes) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
    await audit(req.user.id, 'inspiration.delete', req.params.id);
    res.status(204).end();
  }),
);

// --- Accounts and roles (administrators) ---
studioRouter.get(
  '/accounts',
  requireRole('admin'),
  asyncHandler(async (_req, res) => {
    const rows = await query(
      'SELECT id, name, email, role, created_at FROM users ORDER BY created_at DESC LIMIT 500',
    );
    res.json({
      items: rows.map((row) => ({ id: row.id, name: row.name, email: row.email, role: row.role, createdAt: row.created_at })),
    });
  }),
);

studioRouter.put(
  '/accounts/:id/role',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const role = req.body?.role;
    if (!['user', 'editor', 'admin'].includes(role))
      throw new ApiError(400, 'Choose user, editor or admin.', 'ROLE_INVALID');
    if (req.params.id === req.user.id)
      throw new ApiError(409, 'You cannot change your own role. Ask another administrator.', 'SELF_ROLE');
    const rows = await query('SELECT id, role FROM users WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That account was not found.', 'NOT_FOUND');
    await exec('UPDATE users SET role = ?, updated_at = ? WHERE id = ?', [role, nowIso(), req.params.id]);
    await audit(req.user.id, 'account.role', req.params.id, { from: rows[0].role, to: role });
    res.json({ ok: true, role });
  }),
);

// --- AI usage and entitlements (administrators) ---
studioRouter.get(
  '/ai/usage',
  requireRole('admin'),
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT ai_usage.user_id, users.email, users.name, ai_usage.day, ai_usage.attempts
         FROM ai_usage JOIN users ON users.id = ai_usage.user_id
        ORDER BY ai_usage.day DESC, ai_usage.attempts DESC LIMIT 200`,
    );
    res.json({
      items: rows.map((row) => ({ userId: row.user_id, email: row.email, name: row.name, day: row.day, attempts: row.attempts })),
    });
  }),
);

studioRouter.get(
  '/ai/entitlements',
  requireRole('admin'),
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT ai_entitlements.user_id, users.email, users.name, ai_entitlements.paid_until, ai_entitlements.note
         FROM ai_entitlements JOIN users ON users.id = ai_entitlements.user_id
        ORDER BY ai_entitlements.updated_at DESC LIMIT 200`,
    );
    res.json({
      items: rows.map((row) => ({ userId: row.user_id, email: row.email, name: row.name, paidUntil: row.paid_until, note: row.note })),
    });
  }),
);

studioRouter.put(
  '/ai/entitlements/:userId',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const paidUntil = req.body?.paidUntil;
    if (paidUntil !== null && !isIsoDateTime(paidUntil))
      throw new ApiError(400, 'Provide the expiry date/time or null to revoke access.', 'PAID_UNTIL_INVALID');
    const rows = await query('SELECT id FROM users WHERE id = ?', [req.params.userId]);
    if (!rows.length) throw new ApiError(404, 'That account was not found.', 'NOT_FOUND');
    const normalized = paidUntil ? new Date(paidUntil).toISOString() : null;
    const note = cleanText(req.body?.note, 300);
    const existing = await query('SELECT user_id FROM ai_entitlements WHERE user_id = ?', [req.params.userId]);
    if (existing.length) {
      await exec(
        'UPDATE ai_entitlements SET paid_until = ?, note = ?, updated_by = ?, updated_at = ? WHERE user_id = ?',
        [normalized, note, req.user.id, nowIso(), req.params.userId],
      );
    } else {
      await exec(
        'INSERT INTO ai_entitlements (user_id, paid_until, note, updated_by, updated_at) VALUES (?, ?, ?, ?, ?)',
        [req.params.userId, normalized, note, req.user.id, nowIso()],
      );
    }
    await audit(req.user.id, 'ai.entitlement', req.params.userId, { paidUntil: normalized, note });
    res.json({ ok: true, paidUntil: normalized });
  }),
);

// --- Finance report (administrators only; editors cannot access reports) ---
studioRouter.get(
  '/donations',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const status = cleanText(req.query.status, 16);
    const conditions = [];
    const params = [];
    if (['pending', 'success', 'failed', 'reversed'].includes(status)) {
      conditions.push('status = ?');
      params.push(status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = clampInt(req.query.page, 1, 10000, 1);
    const limit = clampInt(req.query.limit, 1, 500, 50);
    const offset = (page - 1) * limit;
    const totalsRows = await query(
      'SELECT status, COUNT(*) AS count, SUM(amount_cents) AS cents FROM donations GROUP BY status',
    );
    const totals = {};
    for (const row of totalsRows) totals[row.status] = { count: row.count, amount: Math.round((row.cents ?? 0) / 100) };
    const totalRows = await query(`SELECT COUNT(*) AS total FROM donations ${where}`, params);
    const rows = await query(
      `SELECT donations.*, users.email AS user_email FROM donations LEFT JOIN users ON users.id = donations.user_id
        ${where} ORDER BY donations.created_at DESC LIMIT ? OFFSET ?`,
      [...params, Math.min(limit, 500), offset],
    );
    res.json({
      items: rows.map((row) => ({
        ...donationToApi(row),
        email: row.user_email ?? null,
      })),
      page,
      limit,
      total: totalRows[0]?.total ?? 0,
      hasMore: offset + rows.length < (totalRows[0]?.total ?? 0),
      totals,
    });
  }),
);

studioRouter.get(
  '/audit',
  requireRole('admin'),
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT audit_log.*, users.email AS actor_email FROM audit_log LEFT JOIN users ON users.id = audit_log.actor_id
        ORDER BY audit_log.created_at DESC LIMIT 200`,
    );
    res.json({
      items: rows.map((row) => ({
        id: row.id,
        actor: row.actor_email ?? row.actor_id,
        action: row.action,
        target: row.target,
        details: row.details ? JSON.parse(row.details) : null,
        createdAt: row.created_at,
      })),
    });
  }),
);
