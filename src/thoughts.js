// Community verse thoughts: a public, verse-keyed conversation shared by
// every translation. The reference (book/chapter/verse) is the key — an
// English reader and a Swahili reader of Genesis 1:1 see one discussion.
// Reading is open to guests; writing needs an account. Every count in the
// app reflects only live (visible) contributions. Offline-written drafts
// arrive through POST /bible/thoughts/sync, idempotent per client uuid.
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { exec, query } from './db.js';
import { requireAuth } from './auth.js';
import { ApiError, asyncHandler, cleanText, clampInt, nowIso } from './util.js';

export const thoughtsRouter = Router();

const MAX_BODY = 1000;
const DAILY_LIMIT = 30;
const EDIT_WINDOW_MS = 10 * 60 * 1000;
const PAGE_SIZE = 50;
const AUTOHIDE_REPORTS = 3;

function refFromRequest(req) {
  const bookId = clampInt(req.query.bookId, 1, 66, 0);
  const chapter = clampInt(req.query.chapter, 1, 176, 0);
  const verse = clampInt(req.query.verse, 1, 176, 0);
  if (!bookId || !chapter || !verse)
    throw new ApiError(400, 'Provide the book, chapter and verse.', 'REF_INVALID');
  return { bookId, chapter, verse };
}

function thoughtToApi(row, userId, likes = 0, liked = false) {
  return {
    id: row.id,
    name: row.name ?? 'Member',
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    edited: row.updated_at !== row.created_at,
    mine: Boolean(userId && row.user_id === userId),
    likes,
    liked,
  };
}

async function findThought(id) {
  const rows = await query(
    'SELECT * FROM verse_thoughts WHERE id = ? LIMIT 1',
    [id],
  );
  return rows[0] ?? null;
}

// Per-book contributor badges and per-chapter totals in one small payload.
thoughtsRouter.get(
  '/bible/thoughts/summary',
  asyncHandler(async (_req, res) => {
    const books = await query(
      "SELECT book_id AS bookId, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' GROUP BY book_id",
    );
    const chapters = await query(
      "SELECT book_id AS bookId, chapter, COUNT(DISTINCT user_id) AS contributors, COUNT(*) AS thoughts FROM verse_thoughts WHERE status = 'live' GROUP BY book_id, chapter",
    );
    res.json({ books, chapters });
  }),
);

// Chapter view: total conversation size plus per-verse badges.
thoughtsRouter.get(
  '/bible/thoughts/chapter',
  asyncHandler(async (req, res) => {
    const bookId = clampInt(req.query.bookId, 1, 66, 0);
    const chapter = clampInt(req.query.chapter, 1, 176, 0);
    if (!bookId || !chapter)
      throw new ApiError(400, 'Provide the book and chapter.', 'REF_INVALID');
    const verses = await query(
      "SELECT verse, COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' AND book_id = ? AND chapter = ? GROUP BY verse ORDER BY verse",
      [bookId, chapter],
    );
    const totals = await query(
      "SELECT COUNT(*) AS thoughts, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' AND book_id = ? AND chapter = ?",
      [bookId, chapter],
    );
    res.json({
      thoughts: totals[0]?.thoughts ?? 0,
      contributors: totals[0]?.contributors ?? 0,
      verses,
    });
  }),
);

// The thread for one verse, newest first. Guests read; `mine` marks the
// reader's own thoughts so the app can offer edit and delete.
thoughtsRouter.get(
  '/bible/thoughts/verse',
  asyncHandler(async (req, res) => {
    const ref = refFromRequest(req);
    const offset = clampInt(req.query.offset, 0, 10000, 0);
    // Facebook shape: one level of thoughts, replies flattened under their
    // top parent (a reply to a reply attaches to the same parent).
    const rows = await query(
      `SELECT t.*, u.name AS name,
        (SELECT COUNT(*) FROM verse_thought_likes l WHERE l.thought_id = t.id) AS likes,
        (SELECT COUNT(*) FROM verse_thoughts r WHERE r.parent_id = t.id AND r.status = 'live') AS reply_count
        FROM verse_thoughts t
        LEFT JOIN users u ON u.id = t.user_id
        WHERE t.status = 'live' AND t.book_id = ? AND t.chapter = ? AND t.verse = ? AND t.parent_id IS NULL
        ORDER BY t.created_at DESC, t.id DESC LIMIT ${PAGE_SIZE} OFFSET ${offset}`,
      [ref.bookId, ref.chapter, ref.verse],
    );
    const replyRows = rows.length
      ? await query(
          `SELECT t.*, u.name AS name,
          (SELECT COUNT(*) FROM verse_thought_likes l WHERE l.thought_id = t.id) AS likes
          FROM verse_thoughts t
          LEFT JOIN users u ON u.id = t.user_id
          WHERE t.status = 'live' AND t.parent_id IN (${rows.map(() => '?').join(',')})
          ORDER BY t.created_at ASC, t.id ASC`,
          rows.map((row) => row.id),
        )
      : [];
    const likedByMe = new Set(
      req.user
        ? (
            await query(
              `SELECT thought_id FROM verse_thought_likes WHERE user_id = ? AND thought_id IN (${[...rows, ...replyRows].map(() => '?').join(',') || "''"})`,
              [...rows, ...replyRows].map((row) => row.id),
            )
          ).map((row) => row.thought_id)
        : [],
    );
    const totals = await query(
      "SELECT COUNT(*) AS total, COUNT(DISTINCT user_id) AS contributors FROM verse_thoughts WHERE status = 'live' AND book_id = ? AND chapter = ? AND verse = ?",
      [ref.bookId, ref.chapter, ref.verse],
    );
    const repliesByParent = new Map();
    for (const row of replyRows) {
      const list = repliesByParent.get(row.parent_id) ?? [];
      list.push(thoughtToApi(row, req.user?.id, Number(row.likes ?? 0), likedByMe.has(row.id)));
      repliesByParent.set(row.parent_id, list);
    }
    res.json({
      total: totals[0]?.total ?? 0,
      contributors: totals[0]?.contributors ?? 0,
      items: rows.map((row) => ({
        ...thoughtToApi(row, req.user?.id, Number(row.likes ?? 0), likedByMe.has(row.id)),
        replyCount: Number(row.reply_count ?? 0),
        replies: repliesByParent.get(row.id) ?? [],
      })),
    });
  }),
);

function validatedThoughtInput(body) {
  const bookId = clampInt(body?.bookId, 1, 66, 0);
  const chapter = clampInt(body?.chapter, 1, 176, 0);
  const verse = clampInt(body?.verse, 1, 176, 0);
  if (!bookId || !chapter || !verse)
    throw new ApiError(400, 'Provide the book, chapter and verse.', 'REF_INVALID');
  const text = cleanText(body?.body, MAX_BODY);
  if (!text || text.length < 2)
    throw new ApiError(400, 'Write a thought before publishing it.', 'BODY_REQUIRED');
  const clientUuid = cleanText(body?.clientUuid, 64);
  if (clientUuid && !/^[A-Za-z0-9_-]{8,64}$/.test(clientUuid))
    throw new ApiError(400, 'The offline draft id is malformed.', 'CLIENT_UUID_INVALID');
  return { bookId, chapter, verse, text, clientUuid: clientUuid || null, parentId: null };
}

/** Replies attach to the top-level thought they respond to; a reply to a
 *  reply flattens onto the same parent, Facebook style. */
async function resolveParent(parentThoughtId, ref) {
  const wanted = cleanText(parentThoughtId, 64);
  if (!wanted) return null;
  const rows = await query('SELECT * FROM verse_thoughts WHERE id = ? LIMIT 1', [wanted]);
  const parent = rows[0];
  if (!parent || parent.status !== 'live')
    throw new ApiError(404, 'That thought can no longer be replied to.', 'PARENT_NOT_FOUND');
  if (parent.book_id !== ref.bookId || parent.chapter !== ref.chapter || parent.verse !== ref.verse)
    throw new ApiError(400, 'Replies belong on the same verse as the thought they answer.', 'PARENT_REF_MISMATCH');
  return parent.parent_id ?? parent.id;
}

async function dailyCount(userId) {
  const dayStart = `${nowIso().slice(0, 10)}T00:00:00.000Z`;
  const rows = await query(
    'SELECT COUNT(*) AS n FROM verse_thoughts WHERE user_id = ? AND created_at >= ?',
    [userId, dayStart],
  );
  return rows[0]?.n ?? 0;
}

async function insertThought(userId, input) {
  const id = randomUUID();
  const at = nowIso();
  await exec(
    `INSERT INTO verse_thoughts (id, user_id, book_id, chapter, verse, body, status, parent_id, client_uuid, report_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'live', ?, ?, 0, ?, ?)`,
    [id, userId, input.bookId, input.chapter, input.verse, input.text, input.parentId ?? null, input.clientUuid, at, at],
  );
  return { id, createdAt: at, updatedAt: at };
}

thoughtsRouter.post(
  '/bible/thoughts',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = validatedThoughtInput(req.body);
    if ((await dailyCount(req.user.id)) >= DAILY_LIMIT)
      throw new ApiError(
        429,
        'You have shared plenty today. Please come back tomorrow to share more.',
        'DAILY_LIMIT',
      );
    if (input.clientUuid) {
      const existing = await query(
        'SELECT * FROM verse_thoughts WHERE user_id = ? AND client_uuid = ? LIMIT 1',
        [req.user.id, input.clientUuid],
      );
      if (existing.length) {
        return res.json({ ...thoughtToApi(existing[0], req.user.id), duplicate: true });
      }
    }
    input.parentId = await resolveParent(req.body?.parentThoughtId, input);
    const created = await insertThought(req.user.id, input);
    res
      .status(201)
      .json(thoughtToApi({ ...created, ...input, user_id: req.user.id, name: req.user.name, status: 'live', report_count: 0 }, req.user.id));
  }),
);

thoughtsRouter.patch(
  '/bible/thoughts/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await findThought(req.params.id);
    if (!row || row.user_id !== req.user.id)
      throw new ApiError(404, 'That thought was not found on your account.', 'NOT_FOUND');
    if (row.status !== 'live')
      throw new ApiError(403, 'This thought is hidden by moderation.', 'THOUGHT_HIDDEN');
    const createdAt = Date.parse(row.created_at);
    if (!Number.isFinite(createdAt) || Date.now() - createdAt >= EDIT_WINDOW_MS)
      throw new ApiError(403, 'You can edit a thought within 10 minutes of posting.', 'EDIT_WINDOW_CLOSED');
    const text = cleanText(req.body?.body, MAX_BODY);
    if (!text || text.length < 2)
      throw new ApiError(400, 'Write a thought before saving it.', 'BODY_REQUIRED');
    await exec('UPDATE verse_thoughts SET body = ?, updated_at = ? WHERE id = ?', [text, nowIso(), row.id]);
    const updated = await findThought(row.id);
    res.json(thoughtToApi({ ...updated, name: req.user.name }, req.user.id));
  }),
);

thoughtsRouter.delete(
  '/bible/thoughts/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await findThought(req.params.id);
    if (!row || row.user_id !== req.user.id)
      throw new ApiError(404, 'That thought was not found on your account.', 'NOT_FOUND');
    await exec('DELETE FROM verse_thoughts WHERE parent_id = ?', [row.id]); // replies go with their parent
    await exec('DELETE FROM verse_thoughts WHERE id = ?', [row.id]);
    await exec('DELETE FROM verse_thought_reports WHERE thought_id = ?', [row.id]);
    res.json({ ok: true });
  }),
);

// Like toggle: one like per member per thought; idempotent both ways.
thoughtsRouter.post(
  '/bible/thoughts/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await findThought(req.params.id);
    if (!row || row.status !== 'live')
      throw new ApiError(404, 'That thought was not found.', 'NOT_FOUND');
    const existing = await query(
      'SELECT 1 AS one FROM verse_thought_likes WHERE thought_id = ? AND user_id = ? LIMIT 1',
      [row.id, req.user.id],
    );
    let liked;
    if (existing.length) {
      await exec('DELETE FROM verse_thought_likes WHERE thought_id = ? AND user_id = ?', [row.id, req.user.id]);
      liked = false;
    } else {
      await exec('INSERT INTO verse_thought_likes (thought_id, user_id, created_at) VALUES (?, ?, ?)', [
        row.id,
        req.user.id,
        nowIso(),
      ]);
      liked = true;
    }
    const totals = await query('SELECT COUNT(*) AS likes FROM verse_thought_likes WHERE thought_id = ?', [row.id]);
    res.json({ ok: true, liked, likes: totals[0]?.likes ?? 0 });
  }),
);

// Reporting: one report per member per thought; enough distinct reports hide
// the thought automatically until staff review.
thoughtsRouter.post(
  '/bible/thoughts/:id/report',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await findThought(req.params.id);
    if (!row || row.status !== 'live')
      throw new ApiError(404, 'That thought was not found.', 'NOT_FOUND');
    if (row.user_id === req.user.id)
      throw new ApiError(400, 'You cannot report your own thought.', 'REPORT_SELF');
    const reason = cleanText(req.body?.reason, 200) || null;
    const existing = await query(
      'SELECT 1 AS one FROM verse_thought_reports WHERE thought_id = ? AND user_id = ? LIMIT 1',
      [row.id, req.user.id],
    );
    if (existing.length) {
      return res.json({ ok: true, alreadyReported: true, reportCount: row.report_count });
    }
    const at = nowIso();
    await exec(
      'INSERT INTO verse_thought_reports (thought_id, user_id, reason, created_at) VALUES (?, ?, ?, ?)',
      [row.id, req.user.id, reason, at],
    );
    const reportCount = row.report_count + 1;
    await exec('UPDATE verse_thoughts SET report_count = ?, updated_at = ? WHERE id = ?', [
      reportCount,
      row.updated_at, // a report is not an edit: keep the edited marker honest
      row.id,
    ]);
    if (reportCount >= AUTOHIDE_REPORTS) {
      await exec("UPDATE verse_thoughts SET status = 'hidden', updated_at = ? WHERE id = ?", [at, row.id]);
    }
    res.json({ ok: true, reportCount, hidden: reportCount >= AUTOHIDE_REPORTS });
  }),
);

// Offline drafts sync: idempotent per (user, clientUuid). A draft that was
// already published from another device or an earlier retry answers
// duplicate with its server id; drafts beyond the daily limit stay local.
thoughtsRouter.post(
  '/bible/thoughts/sync',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 50) : [];
    const results = [];
    for (const item of items) {
      try {
        const input = validatedThoughtInput(item);
        const existing = await query(
          'SELECT * FROM verse_thoughts WHERE user_id = ? AND client_uuid = ? LIMIT 1',
          [req.user.id, input.clientUuid],
        );
        if (existing.length) {
          results.push({ clientUuid: input.clientUuid, status: 'duplicate', id: existing[0].id });
          continue;
        }
        if ((await dailyCount(req.user.id)) >= DAILY_LIMIT) {
          results.push({ clientUuid: input.clientUuid, status: 'limit' });
          continue;
        }
        input.parentId = await resolveParent(item.parentThoughtId, input);
        const created = await insertThought(req.user.id, input);
        results.push({ clientUuid: input.clientUuid, status: 'created', id: created.id });
      } catch (error) {
        results.push({
          clientUuid: cleanText(item?.clientUuid, 64) || null,
          status: error instanceof ApiError ? 'invalid' : 'error',
          code: error instanceof ApiError ? error.code : undefined,
        });
      }
    }
    res.json({ results });
  }),
);
