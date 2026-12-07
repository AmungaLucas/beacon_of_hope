// Studio endpoints for the admin dashboard (next milestone's frontend).
// Role model: readers ('user'), editors, administrators. Editors save drafts and
// submit them for review; administrators approve, publish, schedule, update
// published work, manage roles, AI entitlements, and finance reports. Role
// changes and entitlement adjustments are audited.
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { exec, query, tx } from './db.js';
import { config } from './config.js';
import { requireRole } from './auth.js';
import { generateDevotionalDraft } from './devotional-ai.js';
import { planWhatsapp, queueWhatsapp, whatsappPlanToken } from './whatsapp.js';
import {
  ApiError,
  asyncHandler,
  cleanText,
  clampInt,
  devotionalToApi,
  donationToApi,
  ensureCategory,
  getTikTokVideoId,
  hashPassword,
  isIsoDateTime,
  likePattern,
  nowIso,
  utcDateToday,
  uuid,
  verifyPassword,
} from './util.js';
import { addDays } from './streak.js';

// Curated rotation for the daily autofill (cPanel cron / dashboard button):
// well-known, pastoral passages cycling by day of year.
const AUTOFILL_PASSAGES = [
  { bookId: 19, chapter: 23, verseStart: 1, verseEnd: 6 },
  { bookId: 43, chapter: 15, verseStart: 1, verseEnd: 8 },
  { bookId: 40, chapter: 6, verseStart: 25, verseEnd: 34 },
  { bookId: 50, chapter: 4, verseStart: 4, verseEnd: 9 },
  { bookId: 23, chapter: 41, verseStart: 10, verseEnd: 13 },
  { bookId: 45, chapter: 8, verseStart: 28, verseEnd: 39 },
  { bookId: 19, chapter: 46, verseStart: 1, verseEnd: 7 },
  { bookId: 43, chapter: 14, verseStart: 1, verseEnd: 6 },
  { bookId: 20, chapter: 3, verseStart: 5, verseEnd: 8 },
  { bookId: 47, chapter: 4, verseStart: 16, verseEnd: 18 },
  { bookId: 19, chapter: 91, verseStart: 1, verseEnd: 6 },
  { bookId: 24, chapter: 29, verseStart: 11, verseEnd: 13 },
  { bookId: 40, chapter: 11, verseStart: 28, verseEnd: 30 },
  { bookId: 49, chapter: 2, verseStart: 4, verseEnd: 10 },
  { bookId: 6, chapter: 1, verseStart: 7, verseEnd: 9 },
  { bookId: 25, chapter: 3, verseStart: 22, verseEnd: 26 },
];

// Tomorrow's publication slot: 05:00 East Africa Time (02:00 UTC), ISO string
// matching how publish_at is stored everywhere else.
function tomorrowSlot() {
  const day = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const y = day.getUTCFullYear();
  const m = String(day.getUTCMonth() + 1).padStart(2, '0');
  const d = String(day.getUTCDate()).padStart(2, '0');
  return { iso: `${y}-${m}-${d}T02:00:00.000Z`, dayStart: `${y}-${m}-${d}`, day: y * 10000 + Number(m) * 100 + Number(d) };
}

export const studioRouter = Router();

// --- Daily autofill: make sure tomorrow has a devotion in the pipeline.
// Registered BEFORE the editor-level guard so cPanel cron can call it with
// x-cron-secret; administrators can also call it from the dashboard. ---
studioRouter.post(
  '/devotionals/autofill',
  asyncHandler(async (req, res) => {
    const cronOk =
      config.cronSecret &&
      (req.headers['x-cron-secret'] || '').toString() === config.cronSecret;
    const adminOk = req.user?.role === 'admin';
    if (!cronOk && !adminOk)
      throw new ApiError(401, 'Autofill needs an administrator or the cron secret.', 'AUTH_REQUIRED');

    const slot = tomorrowSlot();
    const existing = await query(
      `SELECT id, status FROM devotionals
        WHERE publish_at >= ? AND publish_at < ?
        LIMIT 1`,
      [slot.dayStart, `${slot.dayStart}T23:59:59.999Z`],
    );
    const upcoming = await query(
      `SELECT id FROM devotionals WHERE status IN ('draft','review') AND publish_at IS NOT NULL LIMIT 1`,
    );
    if (existing.length) {
      return res.json({ ok: true, created: false, reason: 'already scheduled', status: existing[0].status });
    }
    if (upcoming.length) {
      return res.json({ ok: true, created: false, reason: 'a draft/review devotion is already waiting', status: 'review' });
    }

    const passage = AUTOFILL_PASSAGES[slot.day % AUTOFILL_PASSAGES.length];
    let draft;
    try {
      draft = await generateDevotionalDraft({ ...passage, category: 'Daily walk' });
    } catch (error) {
      throw new ApiError(502, `The AI writer could not complete the draft (${String(error?.message || error).slice(0, 80)}). Try again in a moment.`, 'GENERATION_FAILED');
    }
    const id = uuid();
    const now = nowIso();
    await exec(
      `INSERT INTO devotionals (id, category, book_id, chapter, verse_start, verse_end, minutes,
        title_en, subtitle_en, reflection_en, application_en, prayer_en, question_en,
        title_sw, subtitle_sw, reflection_sw, application_sw, prayer_sw, question_sw,
        status, publish_at, created_by, created_at, updated_at)
       VALUES (?, 'Daily walk', ?, ?, ?, ?, 5, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'review', ?, NULL, ?, ?)`,
      [id, passage.bookId, passage.chapter, passage.verseStart, passage.verseEnd,
        draft.en.title, draft.en.subtitle, draft.en.reflection, draft.en.application, draft.en.prayer, draft.en.question,
        draft.sw.title, draft.sw.subtitle, draft.sw.reflection, draft.sw.application, draft.sw.prayer, draft.sw.question,
        slot.iso, now, now],
    );
    if (adminOk) await audit(req.user.id, 'devotional.autofill', id, { publishAt: slot.iso });
    res.json({ ok: true, created: true, id, publishAt: slot.iso, status: 'review' });
  }),
);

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

// What the studio shows the team: the stored status plus the publish moment.
// A row marked published whose publish_at is still in the future is — to the
// team and to the truth — scheduled, not yet published.
function effectiveStatus(row, nowMs = Date.now()) {
  if (row.status === 'published' && row.publish_at && Date.parse(row.publish_at) > nowMs) return 'scheduled';
  return row.status;
}

// --- Devotionals management ---
studioRouter.get(
  '/devotionals',
  asyncHandler(async (req, res) => {
    const conditions = [];
    const params = [];
    const nowIsoString = nowIso();
    const status = cleanText(req.query.status, 16);
    if (status === 'scheduled') {
      // Scheduled = published content whose publish moment is still ahead.
      conditions.push("status = 'published' AND publish_at IS NOT NULL AND publish_at > ?");
      params.push(nowIsoString);
    } else if (['draft', 'review', 'published'].includes(status)) {
      if (status === 'published') {
        conditions.push("status = 'published' AND (publish_at IS NULL OR publish_at <= ?)");
        params.push(nowIsoString);
      } else {
        conditions.push('status = ?');
        params.push(status);
      }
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
      items: rows.map((row) => ({ ...devotionalToApi(row), status: row.status, effectiveStatus: effectiveStatus(row) })),
      page,
      limit,
      total: totalRows[0]?.total ?? 0,
      hasMore: offset + rows.length < (totalRows[0]?.total ?? 0),
    });
  }),
);

// The categories the studio's selectors offer — the devotional editor's
// datalist, the WhatsApp group selector and the schedule dialog all read this
// one list. Source of truth is the categories table (seeded from historic
// usage by the migration, extended automatically whenever content is saved
// with a new name); the DISTINCT fallback covers stores predating the table.
studioRouter.get(
  '/devotionals/categories',
  asyncHandler(async (_req, res) => {
    let rows = await query('SELECT name FROM categories ORDER BY name LIMIT 200');
    if (!rows.length) {
      rows = await query(
        `SELECT DISTINCT TRIM(category) AS name FROM devotionals WHERE category <> ''
         UNION
         SELECT DISTINCT TRIM(category) FROM whatsapp_groups WHERE category <> ''
         ORDER BY name LIMIT 200`,
      );
    }
    res.json({ items: rows.map((row) => row.name).filter(Boolean) });
  }),
);

// ---- Unified category management (Categories page) ----
// Editors and administrators share this list across modules. Renames cascade
// to every devotional and group row so the stored strings stay canonical;
// deletes refuse to orphan content unless ?detach=1 clears the references.
// The mobile app never calls /studio/* — it only displays the category string
// stored on each content row — so this page cannot change its behaviour.
studioRouter.get(
  '/categories',
  requireRole('editor'),
  asyncHandler(async (_req, res) => {
    const rows = await query(`
      SELECT c.id, c.name, c.description, c.updated_at AS updatedAt,
        (SELECT COUNT(*) FROM devotionals d WHERE LOWER(TRIM(d.category)) = LOWER(c.name)) AS devotionalsCount,
        (SELECT COUNT(*) FROM whatsapp_groups g WHERE LOWER(TRIM(g.category)) = LOWER(c.name)) AS groupsCount
      FROM categories c
      ORDER BY c.name`);
    res.json({ items: rows });
  }),
);

studioRouter.post(
  '/categories',
  requireRole('editor'),
  asyncHandler(async (req, res) => {
    const name = cleanText(req.body?.name, 60);
    if (!name) throw new ApiError(400, 'Give the category a name.', 'NAME_REQUIRED');
    const dup = await query('SELECT id FROM categories WHERE LOWER(name) = LOWER(?)', [name]);
    if (dup.length) throw new ApiError(409, `"${name}" is already on the list.`, 'CATEGORY_EXISTS');
    const id = uuid();
    const now = nowIso();
    await exec(
      'INSERT INTO categories (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      [id, name, cleanText(req.body?.description, 200) || null, now, now],
    );
    res.status(201).json({
      item: {
        id, name,
        description: cleanText(req.body?.description, 200) || null,
        updatedAt: now, devotionalsCount: 0, groupsCount: 0,
      },
    });
  }),
);

studioRouter.put(
  '/categories/:id',
  requireRole('editor'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id, name FROM categories WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That category was not found.', 'NOT_FOUND');
    const current = rows[0];
    const name = req.body?.name !== undefined ? cleanText(req.body.name, 60) : current.name;
    if (!name) throw new ApiError(400, 'Give the category a name.', 'NAME_REQUIRED');
    if (name.toLowerCase() !== current.name.toLowerCase()) {
      const dup = await query('SELECT id FROM categories WHERE LOWER(name) = LOWER(?) AND id <> ?', [name, req.params.id]);
      if (dup.length) throw new ApiError(409, `"${name}" is already on the list.`, 'CATEGORY_EXISTS');
    }
    const description = req.body?.description !== undefined
      ? cleanText(req.body.description, 200) || null
      : null;
    await exec(
      'UPDATE categories SET name = ?, description = COALESCE(?, description), updated_at = ? WHERE id = ?',
      [name, description, nowIso(), req.params.id],
    );
    // Cascade the rename so stored category strings stay canonical everywhere
    // (matching is case-insensitive either way — this keeps the data tidy).
    if (name !== current.name) {
      await exec('UPDATE devotionals SET category = ?, updated_at = ? WHERE LOWER(TRIM(category)) = LOWER(?)', [name, nowIso(), current.name]);
      await exec('UPDATE whatsapp_groups SET category = ?, updated_at = ? WHERE LOWER(TRIM(category)) = LOWER(?)', [name, nowIso(), current.name]);
    }
    res.json({ ok: true, name });
  }),
);

studioRouter.delete(
  '/categories/:id',
  requireRole('editor'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id, name FROM categories WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That category was not found.', 'NOT_FOUND');
    const { id, name } = rows[0];
    const inUse = await query(`
      SELECT
        (SELECT COUNT(*) FROM devotionals WHERE LOWER(TRIM(category)) = LOWER(?)) AS devotionalsCount,
        (SELECT COUNT(*) FROM whatsapp_groups WHERE LOWER(TRIM(category)) = LOWER(?)) AS groupsCount`,
      [name, name]);
    const { devotionalsCount, groupsCount } = inUse[0];
    if (Number(devotionalsCount) + Number(groupsCount) > 0 && req.query.detach !== '1') {
      throw new ApiError(
        409,
        `"${name}" is still used by ${devotionalsCount} devotional${devotionalsCount === 1 ? '' : 's'} and ${groupsCount} group${groupsCount === 1 ? '' : 's'}. Detach it first to remove.`,
        'CATEGORY_IN_USE',
      );
    }
    if (req.query.detach === '1') {
      await exec('UPDATE devotionals SET category = ? WHERE LOWER(TRIM(category)) = LOWER(?)', ['', name]);
      await exec('UPDATE whatsapp_groups SET category = ? WHERE LOWER(TRIM(category)) = LOWER(?)', ['', name]);
    }
    await exec('DELETE FROM categories WHERE id = ?', [id]);
    res.json({ ok: true, detached: Number(devotionalsCount) + Number(groupsCount) });
  }),
);

studioRouter.get(
  '/devotionals/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    res.json({ ...devotionalToApi(rows[0]), status: rows[0].status, effectiveStatus: effectiveStatus(rows[0]) });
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
    // A new category typed in the editor joins the shared list immediately,
    // so the WhatsApp selectors offer it without a trip to the Categories page.
    await ensureCategory(query, exec, values.category).catch(() => {});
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
    await ensureCategory(query, exec, category).catch(() => {});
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

studioRouter.get(
  '/devotionals/:id/whatsapp-plan',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'Content was not found.', 'NOT_FOUND');
    if (!isIsoDateTime(req.query.publishAt))
      throw new ApiError(400, 'Provide the publication time as a date and time.', 'PUBLISH_AT_REQUIRED');
    const publishAt = new Date(req.query.publishAt).toISOString();
    const items = await planWhatsapp('devotional', rows[0], publishAt);
    res.json({ items, token: whatsappPlanToken(items) });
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
    // WhatsApp delivery is explicit: the dashboard's checkbox decides. The
    // plan/token dance only happens when the team chose to deliver there.
    const sendWhatsapp = req.body?.whatsapp !== false;
    await tx(async (connection) => {
      await connection.exec(
        'UPDATE devotionals SET status = ?, publish_at = ?, reviewed_by = ?, published_by = ?, updated_at = ? WHERE id = ?',
        ['published', publishAt, req.user.id, req.user.id, nowIso(), record.id],
      );
      if (sendWhatsapp) {
        const plan = await planWhatsapp('devotional', rows[0], publishAt, connection);
        if (req.body?.whatsappPlanToken != null && req.body.whatsappPlanToken !== whatsappPlanToken(plan))
          throw new ApiError(409, 'WhatsApp recipients or times changed. Review the delivery plan again.', 'WHATSAPP_PLAN_CHANGED');
        await queueWhatsapp(connection, 'devotional', rows[0], publishAt, plan);
      }
    });
    await audit(req.user.id, 'devotional.publish', record.id, { publishAt, whatsapp: sendWhatsapp });
    res.json({ ok: true, status: 'published', effectiveStatus: effectiveStatus({ status: 'published', publish_at: publishAt }), publishAt, whatsapp: sendWhatsapp });
  }),
);

// --- AI drafting: generate a bilingual devotional for review (never saved
// directly; the editor reviews, edits and posts it through the normal flow) ---
studioRouter.post(
  '/devotionals/generate',
  asyncHandler(async (req, res) => {
    const input = {
      bookId: clampInt(req.body?.bookId, 1, 66, 19),
      chapter: clampInt(req.body?.chapter, 1, 150, 23),
      verseStart: clampInt(req.body?.verseStart, 1, 176, 1),
      verseEnd: clampInt(req.body?.verseEnd, 1, 176, 1),
      category: cleanText(req.body?.category, 60),
      theme: cleanText(req.body?.theme, 300),
    };
    if (input.verseEnd < input.verseStart) input.verseEnd = input.verseStart;
    try {
      const draft = await generateDevotionalDraft(input);
      res.json({ ok: true, draft, input });
    } catch (error) {
      throw new ApiError(502, `The AI writer could not complete the draft (${String(error?.message || error).slice(0, 80)}). Try again in a moment.`, 'GENERATION_FAILED');
    }
  }),
);

studioRouter.post(
  '/devotionals/:id/unpublish',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM devotionals WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That reading was not found.', 'NOT_FOUND');
    await tx(async (connection) => {
      await connection.exec(
        'UPDATE devotionals SET status = ?, publish_at = NULL, updated_at = ? WHERE id = ?',
        ['draft', nowIso(), req.params.id],
      );
      await connection.exec(
        "DELETE FROM whatsapp_queue WHERE kind = ? AND content_id = ? AND status = 'queued'",
        ['devotional', req.params.id],
      );
    });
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

studioRouter.get(
  '/inspirations/:id/whatsapp-plan',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM inspirations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'Content was not found.', 'NOT_FOUND');
    if (!isIsoDateTime(req.query.publishAt))
      throw new ApiError(400, 'Provide the publication time as a date and time.', 'PUBLISH_AT_REQUIRED');
    const publishAt = new Date(req.query.publishAt).toISOString();
    const items = await planWhatsapp('inspiration', rows[0], publishAt);
    res.json({ items, token: whatsappPlanToken(items) });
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
    const sendWhatsapp = req.body?.whatsapp !== false;
    await tx(async (connection) => {
      await connection.exec(
        'UPDATE inspirations SET status = ?, publish_at = ?, updated_at = ? WHERE id = ?',
        ['published', publishAt, nowIso(), req.params.id],
      );
      if (sendWhatsapp) {
        const plan = await planWhatsapp('inspiration', rows[0], publishAt, connection);
        if (req.body?.whatsappPlanToken != null && req.body.whatsappPlanToken !== whatsappPlanToken(plan))
          throw new ApiError(409, 'WhatsApp recipients or times changed. Review the delivery plan again.', 'WHATSAPP_PLAN_CHANGED');
        await queueWhatsapp(connection, 'inspiration', rows[0], publishAt, plan);
      }
    });
    await audit(req.user.id, 'inspiration.publish', req.params.id, { publishAt, whatsapp: sendWhatsapp });
    res.json({ ok: true, status: 'published', publishAt, whatsapp: sendWhatsapp });
  }),
);

studioRouter.post(
  '/inspirations/:id/unpublish',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT * FROM inspirations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
    await tx(async (connection) => {
      await connection.exec(
        'UPDATE inspirations SET status = ?, publish_at = NULL, updated_at = ? WHERE id = ?',
        ['draft', nowIso(), req.params.id],
      );
      await connection.exec(
        "DELETE FROM whatsapp_queue WHERE kind = ? AND content_id = ? AND status = 'queued'",
        ['inspiration', req.params.id],
      );
    });
    await audit(req.user.id, 'inspiration.unpublish', req.params.id);
    res.json({ ok: true, status: 'draft' });
  }),
);

studioRouter.delete(
  '/inspirations/:id',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    await tx(async (connection) => {
      const result = await connection.exec('DELETE FROM inspirations WHERE id = ?', [req.params.id]);
      if (!result.changes) throw new ApiError(404, 'That inspiration was not found.', 'NOT_FOUND');
      await connection.exec(
        "DELETE FROM whatsapp_queue WHERE kind = ? AND content_id = ? AND status = 'queued'",
        ['inspiration', req.params.id],
      );
    });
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

// --- Studio settings: own password, team accounts with shareable credentials ---
// There is no mail service on this box, so invitations work the way the team
// actually communicates: the dashboard generates a one-time temporary password
// and a copy-ready WhatsApp welcome message; the member changes it on first
// sign-in at their own pace.

function tempPassword() {
  // base64url of 12 random bytes: ~96 bits, 16 URL-safe characters.
  return randomBytes(12).toString('base64url');
}

studioRouter.post(
  '/settings/password',
  asyncHandler(async (req, res) => {
    const current = typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
    const next = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
    if (next.length < 8 || next.length > 128)
      throw new ApiError(400, 'Use a password of at least 8 characters.', 'PASSWORD_WEAK');
    const rows = await query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!rows.length) throw new ApiError(404, 'Account not found.', 'NOT_FOUND');
    if (!(await verifyPassword(current, rows[0].password_hash)))
      throw new ApiError(401, 'Your current password is not correct.', 'INVALID_CREDENTIALS');
    await exec('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
      await hashPassword(next),
      nowIso(),
      req.user.id,
    ]);
    await audit(req.user.id, 'account.password', req.user.id);
    res.json({ ok: true });
  }),
);

studioRouter.post(
  '/settings/users',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const name = cleanText(req.body?.name, 80);
    const email = cleanText(req.body?.email, 254).toLowerCase();
    const role = req.body?.role;
    if (!name) throw new ApiError(400, 'Enter the team member’s name.', 'NAME_REQUIRED');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
      throw new ApiError(400, 'Enter a valid email address.', 'EMAIL_INVALID');
    if (!['user', 'editor', 'admin'].includes(role))
      throw new ApiError(400, 'Choose a role for the new account.', 'ROLE_INVALID');
    const existing = await query('SELECT id FROM users WHERE email = ?', [email]);
    if (existing.length)
      throw new ApiError(409, 'An account with this email already exists.', 'EMAIL_TAKEN');
    const id = uuid();
    const password = tempPassword();
    const now = nowIso();
    await exec(
      'INSERT INTO users (id, name, email, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, name, email, await hashPassword(password), role, now, now],
    );
    await audit(req.user.id, 'account.create', id, { email, role });
    res.status(201).json({ ok: true, user: { id, name, email, role }, tempPassword: password });
  }),
);

studioRouter.post(
  '/settings/users/:id/reset-password',
  requireRole('admin'),
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That account was not found.', 'NOT_FOUND');
    const password = tempPassword();
    await exec('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [
      await hashPassword(password),
      nowIso(),
      req.params.id,
    ]);
    // Signing out everywhere forces the member onto the new credentials.
    await exec('DELETE FROM sessions WHERE user_id = ?', [req.params.id]);
    await audit(req.user.id, 'account.password-reset', req.params.id);
    res.json({ ok: true, tempPassword: password });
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

// Mood check-ins: aggregate insights only. No note text and no user ids leave
// this endpoint — the studio sees the shape of the congregation, not confessions.
studioRouter.get(
  '/mood/summary',
  requireRole('editor'),
  asyncHandler(async (req, res) => {
    const asOf = typeof req.query.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf)
      ? req.query.asOf
      : utcDateToday();
    const cutoff7 = addDays(asOf, -6);
    const cutoff30 = addDays(asOf, -29);

    const [byMood, perDay, total30Rows] = await Promise.all([
      query(
        `SELECT mood, COUNT(*) AS n FROM mood_entries WHERE local_date >= ? GROUP BY mood ORDER BY n DESC`,
        [cutoff7],
      ),
      query(
        `SELECT local_date, COUNT(*) AS n FROM mood_entries WHERE local_date >= ? GROUP BY local_date ORDER BY local_date DESC`,
        [cutoff7],
      ),
      query(`SELECT COUNT(*) AS total FROM mood_entries WHERE local_date >= ?`, [cutoff30]),
    ]);

    res.json({
      asOf,
      windowDays: 7,
      total7: byMood.reduce((sum, r) => sum + Number(r.n), 0),
      total30: Number(total30Rows[0]?.total ?? 0),
      byMood: byMood.map((r) => ({ mood: r.mood, count: Number(r.n) })),
      perDay: perDay.map((r) => ({ date: r.local_date, count: Number(r.n) })),
    });
  }),
);

// Journey engagement: aggregate only — streak numbers, completion counts, grace
// and backfill usage. No user ids; a streak belongs to the reader, the studio
// only sees how many runs are alive.
studioRouter.get(
  '/journey/summary',
  requireRole('editor'),
  asyncHandler(async (req, res) => {
    const asOf = typeof req.query.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.asOf)
      ? req.query.asOf
      : utcDateToday();
    const cutoff7 = addDays(asOf, -6);
    const cutoff30 = addDays(asOf, -29);
    const liveCutoff = addDays(asOf, -1); // last completion today or yesterday = a live run

    const [perDay, total7Rows, total30Rows, liveRows, completersRows, graceRows, backfillRows] =
      await Promise.all([
        query(
          `SELECT local_date, COUNT(*) AS n FROM journey_completions WHERE local_date >= ? GROUP BY local_date ORDER BY local_date DESC`,
          [cutoff7],
        ),
        query(`SELECT COUNT(*) AS total FROM journey_completions WHERE local_date >= ?`, [cutoff7]),
        query(`SELECT COUNT(*) AS total FROM journey_completions WHERE local_date >= ?`, [cutoff30]),
        query(
          `SELECT COUNT(*) AS n FROM (SELECT user_id, MAX(local_date) AS last_day FROM journey_completions GROUP BY user_id) t WHERE t.last_day >= ?`,
          [liveCutoff],
        ),
        query(`SELECT COUNT(DISTINCT user_id) AS n FROM journey_completions`),
        query(`SELECT COUNT(*) AS n FROM grace_uses WHERE local_date_missed >= ?`, [cutoff30]),
        query(
          `SELECT COUNT(*) AS n FROM journey_completions WHERE source = 'backfill' AND local_date >= ?`,
          [cutoff30],
        ),
      ]);

    res.json({
      asOf,
      completions7: Number(total7Rows[0]?.total ?? 0),
      completions30: Number(total30Rows[0]?.total ?? 0),
      perDay: perDay.map((r) => ({ date: r.local_date, count: Number(r.n) })),
      activeStreaks: Number(liveRows[0]?.n ?? 0),
      completersTotal: Number(completersRows[0]?.n ?? 0),
      graceUses30: Number(graceRows[0]?.n ?? 0),
      backfills30: Number(backfillRows[0]?.n ?? 0),
    });
  }),
);

// --- Verse thoughts: community contributions across every bible version.
// Editors see the module (stats, popular refs, recent activity, queue);
// administrators hide and restore contributions. Counts only reflect live
// rows, so moderation changes the numbers the app shows immediately. ---
function staffThoughtsGuard(req) {
  if (!req.user || !['admin', 'editor'].includes(req.user.role))
    throw new ApiError(403, 'Staff access is required for verse thoughts.', 'FORBIDDEN');
}

studioRouter.get(
  '/thoughts/stats',
  asyncHandler(async (req, res) => {
    staffThoughtsGuard(req);
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const totals = await query(
      `SELECT
        (SELECT COUNT(*) FROM verse_thoughts WHERE status = 'live') AS thoughts,
        (SELECT COUNT(DISTINCT user_id) FROM verse_thoughts WHERE status = 'live') AS contributors,
        (SELECT COUNT(*) FROM (SELECT DISTINCT book_id, chapter, verse FROM verse_thoughts WHERE status = 'live')) AS verses,
        (SELECT COUNT(*) FROM verse_thoughts WHERE report_count > 0 AND status = 'live') AS reported,
        (SELECT COUNT(*) FROM verse_thoughts WHERE status = 'hidden') AS hidden`,
    );
    const week = await query(
      "SELECT COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' AND created_at >= ?",
      [weekAgo],
    );
    const topBooks = await query(
      "SELECT book_id AS bookId, COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' GROUP BY book_id ORDER BY thoughts DESC, book_id LIMIT 5",
    );
    const topChapters = await query(
      "SELECT book_id AS bookId, chapter, COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' GROUP BY book_id, chapter ORDER BY thoughts DESC, book_id, chapter LIMIT 5",
    );
    const topVerses = await query(
      "SELECT book_id AS bookId, chapter, verse, COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' GROUP BY book_id, chapter, verse ORDER BY thoughts DESC, book_id, chapter, verse LIMIT 5",
    );
    const recent = await query(
      `SELECT t.id, t.book_id AS bookId, t.chapter, t.verse, t.body, t.created_at AS createdAt, u.name AS name
        FROM verse_thoughts t LEFT JOIN users u ON u.id = t.user_id
        WHERE t.status = 'live' ORDER BY t.created_at DESC, t.id DESC LIMIT 12`,
    );
    res.json({
      totals: {
        thoughts: totals[0]?.thoughts ?? 0,
        contributors: totals[0]?.contributors ?? 0,
        verses: totals[0]?.verses ?? 0,
        reported: totals[0]?.reported ?? 0,
        hidden: totals[0]?.hidden ?? 0,
      },
      week: { thoughts: week[0]?.thoughts ?? 0, contributors: week[0]?.contributors ?? 0 },
      topBooks,
      topChapters,
      topVerses,
      recent,
    });
  }),
);

studioRouter.get(
  '/thoughts/moderation',
  asyncHandler(async (req, res) => {
    staffThoughtsGuard(req);
    const filter = cleanText(req.query.filter, 12) || 'queue';
    const conditions = [];
    if (filter === 'reported') conditions.push("status = 'live' AND report_count > 0");
    else if (filter === 'hidden') conditions.push("status = 'hidden'");
    else if (filter === 'live') conditions.push("status = 'live'");
    else conditions.push("status = 'live' AND report_count > 0 OR status = 'hidden'");
    const where = conditions.join(' AND ') === conditions[0] ? conditions[0] : `(${conditions[0]})`;
    const rows = await query(
      `SELECT t.id, t.book_id AS bookId, t.chapter, t.verse, t.body, t.status, t.report_count AS reportCount,
        t.created_at AS createdAt, t.updated_at AS updatedAt, u.name AS name
        FROM verse_thoughts t LEFT JOIN users u ON u.id = t.user_id
        WHERE ${where}
        ORDER BY t.report_count DESC, t.created_at DESC LIMIT 100`,
    );
    res.json({ items: rows });
  }),
);

studioRouter.post(
  '/thoughts/:id/hide',
  asyncHandler(async (req, res) => {
    if (req.user?.role !== 'admin')
      throw new ApiError(403, 'Only administrators can hide contributions.', 'FORBIDDEN');
    const rows = await query('SELECT * FROM verse_thoughts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That thought was not found.', 'NOT_FOUND');
    await exec("UPDATE verse_thoughts SET status = 'hidden', updated_at = ? WHERE id = ?", [nowIso(), req.params.id]);
    await audit(req.user.id, 'thought.hide', req.params.id, { bookId: rows[0].book_id, chapter: rows[0].chapter, verse: rows[0].verse });
    res.json({ ok: true, status: 'hidden' });
  }),
);

studioRouter.post(
  '/thoughts/:id/restore',
  asyncHandler(async (req, res) => {
    if (req.user?.role !== 'admin')
      throw new ApiError(403, 'Only administrators can restore contributions.', 'FORBIDDEN');
    const rows = await query('SELECT * FROM verse_thoughts WHERE id = ? LIMIT 1', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That thought was not found.', 'NOT_FOUND');
    await exec("UPDATE verse_thoughts SET status = 'live', updated_at = ? WHERE id = ?", [nowIso(), req.params.id]);
    await audit(req.user.id, 'thought.restore', req.params.id, { bookId: rows[0].book_id, chapter: rows[0].chapter, verse: rows[0].verse });
    res.json({ ok: true, status: 'live' });
  }),
);
