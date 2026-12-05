// Journey v1 member endpoints: mood check-ins, daily journey completion with
// streaks and grace days, journal export, and the licensed Bible passage proxy.
//
// Guarantees (per the product spec):
//   - Offline-safe: the client sends the device-local date; the server stores it
//     verbatim and stamps its own UTC time for audit. Completions are idempotent
//     per (user, local_date).
//   - Streaks are computed by the shared pure engine (src/streak.js) from stored
//     events, so client and server always agree.
//   - Grace is silent: 2 per rolling 30 days, recorded automatically, never sold.
//   - The journal and mood stores are additive tables; the members' notepad
//     (notes) is never touched by this module. Export is read-only.
//   - The API.BIBLE key never leaves the server; passages are cached in the DB.
import { Router } from 'express';
import { exec, query } from './db.js';
import { requireAuth } from './auth.js';
import { config } from './config.js';
import {
  ApiError,
  asyncHandler,
  clampInt,
  cleanText,
  nowIso,
  uuid,
  devotionalToApi,
} from './util.js';
import {
  addDays,
  daysBetween,
  isValidDate,
  recomputeStreak,
  GRACE_DAYS_TOTAL,
} from './streak.js';

export const memberRouter = Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TZ_RE = /^(Z|[+-](?:1[0-4]|0\d):[0-5]\d)$/;

const MOODS = ['grateful', 'peaceful', 'anxious', 'weary', 'discouraged', 'hopeful', 'numb', 'joyful'];

// USFM book codes and display names for books 1-66 (api.bible uses USFM ids).
const USFM = [
  'GEN', 'EXO', 'LEV', 'NUM', 'DEU', 'JOS', 'JDG', 'RUT', '1SA', '2SA', '1KI', '2KI', '1CH', '2CH',
  'EZR', 'NEH', 'EST', 'JOB', 'PSA', 'PRO', 'ECC', 'SNG', 'ISA', 'JER', 'LAM', 'EZK', 'DAN', 'HOS',
  'JOL', 'AMO', 'OBA', 'JON', 'MIC', 'NAM', 'HAB', 'ZEP', 'HAG', 'ZEC', 'MAL', 'MAT', 'MRK', 'LUK',
  'JHN', 'ACT', 'ROM', '1CO', '2CO', 'GAL', 'EPH', 'PHP', 'COL', '1TH', '2TH', '1TI', '2TI', 'TIT',
  'PHM', 'HEB', 'JAS', '1PE', '2PE', '1JN', '2JN', '3JN', 'JUD', 'REV',
];
const BOOK_NAMES = [
  'Genesis', 'Exodus', 'Leviticus', 'Numbers', 'Deuteronomy', 'Joshua', 'Judges', 'Ruth', '1 Samuel',
  '2 Samuel', '1 Kings', '2 Kings', '1 Chronicles', '2 Chronicles', 'Ezra', 'Nehemiah', 'Esther', 'Job',
  'Psalms', 'Proverbs', 'Ecclesiastes', 'Song of Songs', 'Isaiah', 'Jeremiah', 'Lamentations', 'Ezekiel',
  'Daniel', 'Hosea', 'Joel', 'Amos', 'Obadiah', 'Jonah', 'Micah', 'Nahum', 'Habakkuk', 'Zephaniah',
  'Haggai', 'Zechariah', 'Malachi', 'Matthew', 'Mark', 'Luke', 'John', 'Acts', 'Romans', '1 Corinthians',
  '2 Corinthians', 'Galatians', 'Ephesians', 'Philippians', 'Colossians', '1 Thessalonians',
  '2 Thessalonians', '1 Timothy', '2 Timothy', 'Titus', 'Philemon', 'Hebrews', 'James', '1 Peter',
  '2 Peter', '1 John', '2 John', '3 John', 'Jude', 'Revelation',
];

// Auth is applied per route (not router-wide): this router mounts at /api/v1,
// so a router-level requireAuth would leak onto sibling public routes.
function requireLocalDate(value, field = 'localDate') {  if (typeof value !== 'string' || !DATE_RE.test(value) || !isValidDate(value))
    throw new ApiError(400, 'Provide the date in the YYYY-MM-DD format.', 'DATE_INVALID');
  return value;
}

function optionalTzOffset(value) {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (!text) return '';
  if (!TZ_RE.test(text)) return '';
  return text;
}

function moodToApi(row) {
  return {
    date: row.local_date,
    mood: row.mood,
    note: row.note ?? '',
    tzOffset: row.tz_offset,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function loadStreakEvents(userId) {
  const [completions, graceUses] = await Promise.all([
    query('SELECT local_date FROM journey_completions WHERE user_id = ?', [userId]),
    query('SELECT local_date_missed FROM grace_uses WHERE user_id = ?', [userId]),
  ]);
  return {
    completions: completions.map((r) => r.local_date),
    graceUses: graceUses.map((r) => r.local_date_missed),
  };
}

async function persistGraceUses(userId, dates) {
  const at = nowIso();
  for (const missed of dates) {
    const existing = await query(
      'SELECT local_date_missed FROM grace_uses WHERE user_id = ? AND local_date_missed = ?',
      [userId, missed],
    );
    if (!existing.length) {
      await exec('INSERT INTO grace_uses (user_id, local_date_missed, used_at_utc) VALUES (?, ?, ?)', [
        userId,
        missed,
        at,
      ]);
    }
  }
}

function streakView(result, gracedDates) {
  const view = {
    state: result.state,
    currentStreak: result.currentStreak,
    longestStreak: result.longestStreak,
    graceDaysTotal: GRACE_DAYS_TOTAL,
    graceRemaining: result.graceRemaining,
    lastCompletedDate: result.lastCompleted,
  };
  // The mood calendar marks the days grace quietly kept alive; the persisted
  // truth from grace_uses, capped to the calendar's 90-day window.
  if (gracedDates) view.gracedDates = gracedDates;
  return view;
}

// --- Mood check-in (single-select, optional note, upsert per local day) ---
memberRouter.post(
  '/mood',
  requireAuth,
  asyncHandler(async (req, res) => {
    const localDate = requireLocalDate(req.body?.localDate);
    const mood = cleanText(req.body?.mood, 20).toLowerCase();
    if (!MOODS.includes(mood))
      throw new ApiError(400, 'Pick one of the listed moods.', 'MOOD_INVALID');
    const note = cleanText(req.body?.note, 280);
    const tzOffset = optionalTzOffset(req.body?.tzOffset);
    const at = nowIso();

    const existing = await query('SELECT * FROM mood_entries WHERE user_id = ? AND local_date = ?', [
      req.user.id,
      localDate,
    ]);
    let row;
    if (existing.length) {
      await exec('UPDATE mood_entries SET mood = ?, note = ?, tz_offset = ?, updated_at = ? WHERE user_id = ? AND local_date = ?', [
        mood,
        note,
        tzOffset,
        at,
        req.user.id,
        localDate,
      ]);
      row = { ...existing[0], mood, note, tz_offset: tzOffset, updated_at: at };
    } else {
      await exec(
        'INSERT INTO mood_entries (user_id, local_date, mood, note, tz_offset, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [req.user.id, localDate, mood, note, tzOffset, at, at],
      );
      row = {
        user_id: req.user.id,
        local_date: localDate,
        mood,
        note,
        tz_offset: tzOffset,
        created_at: at,
        updated_at: at,
      };
    }
    res.json({ created: existing.length === 0, entry: moodToApi(row) });
  }),
);

memberRouter.get(
  '/mood',
  requireAuth,
  asyncHandler(async (req, res) => {
    const date = typeof req.query.date === 'string' && DATE_RE.test(req.query.date) ? req.query.date : null;
    const rows = date
      ? await query('SELECT * FROM mood_entries WHERE user_id = ? AND local_date = ?', [req.user.id, date])
      : await query('SELECT * FROM mood_entries WHERE user_id = ? ORDER BY local_date DESC LIMIT 1', [req.user.id]);
    res.json({ entry: rows.length ? moodToApi(rows[0]) : null });
  }),
);

memberRouter.get(
  '/mood/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const days = clampInt(req.query.days, 1, 90, 30);
    const asOf = typeof req.query.asOf === 'string' && DATE_RE.test(req.query.asOf) ? req.query.asOf : null;
    const cutoff = asOf ? addDays(asOf, -(days - 1)) : null;
    const rows = cutoff
      ? await query('SELECT * FROM mood_entries WHERE user_id = ? AND local_date >= ? ORDER BY local_date DESC LIMIT 120', [req.user.id, cutoff])
      : await query('SELECT * FROM mood_entries WHERE user_id = ? ORDER BY local_date DESC LIMIT 120', [req.user.id]);
    res.json({ items: rows.map(moodToApi), moods: MOODS });
  }),
);

// --- Daily journey completion (idempotent per local day) ---
memberRouter.post(
  '/journey/complete',
  requireAuth,
  asyncHandler(async (req, res) => {
    const localDate = requireLocalDate(req.body?.localDate);
    const today = req.body?.today ? requireLocalDate(req.body.today, 'today') : localDate;
    const tzOffset = optionalTzOffset(req.body?.tzOffset);
    const at = nowIso();

    const existing = await query('SELECT * FROM journey_completions WHERE user_id = ? AND local_date = ?', [
      req.user.id,
      localDate,
    ]);
    if (existing.length) {
      const events = await loadStreakEvents(req.user.id);
      const result = recomputeStreak({ ...events, asOf: today });
      return res.json({ status: 'already_completed', streak: streakView(result) });
    }

    await exec(
      `INSERT INTO journey_completions
        (user_id, local_date, completed_at_utc, tz_offset_at_completion, source, synced, created_at)
       VALUES (?, ?, ?, ?, 'live', 1, ?)`,
      [req.user.id, localDate, at, tzOffset, at],
    );

    const events = await loadStreakEvents(req.user.id);
    const result = recomputeStreak({ ...events, asOf: today });
    await persistGraceUses(req.user.id, result.gracedDates);

    res.status(201).json({
      status: 'ok',
      completion: {
        date: localDate,
        completedAtUtc: at,
        tzOffset,
        source: 'live',
      },
      streak: streakView(result),
    });
  }),
);

// --- Backfill: yesterday only, closed once today is completed (E1-E5) ---
memberRouter.post(
  '/journey/backfill',
  requireAuth,
  asyncHandler(async (req, res) => {
    const today = requireLocalDate(req.body?.today, 'today');
    const localDate = requireLocalDate(req.body?.localDate);
    const tzOffset = optionalTzOffset(req.body?.tzOffset);
    const at = nowIso();

    if (daysBetween(localDate, today) !== 1)
      throw new ApiError(400, 'Only yesterday can be completed in hindsight.', 'BACKFILL_WINDOW_CLOSED');

    const todayRows = await query('SELECT local_date FROM journey_completions WHERE user_id = ? AND local_date = ?', [
      req.user.id,
      today,
    ]);
    if (todayRows.length)
      throw new ApiError(409, 'Today is already completed, so yesterday can no longer be backfilled.', 'BACKFILL_WINDOW_CLOSED');

    const existing = await query('SELECT local_date FROM journey_completions WHERE user_id = ? AND local_date = ?', [
      req.user.id,
      localDate,
    ]);
    if (existing.length) {
      const events = await loadStreakEvents(req.user.id);
      const result = recomputeStreak({ ...events, asOf: today, pendingBackfillDate: localDate });
      return res.json({ status: 'already_completed', streak: streakView(result) });
    }

    await exec(
      `INSERT INTO journey_completions
        (user_id, local_date, completed_at_utc, tz_offset_at_completion, source, synced, created_at)
       VALUES (?, ?, ?, ?, 'backfill', 1, ?)`,
      [req.user.id, localDate, at, tzOffset, at],
    );

    const events = await loadStreakEvents(req.user.id);
    const result = recomputeStreak({ ...events, asOf: today, pendingBackfillDate: localDate });
    await persistGraceUses(req.user.id, result.gracedDates);

    res.status(201).json({ status: 'ok', completion: { date: localDate, source: 'backfill' }, streak: streakView(result) });
  }),
);

// --- Today screen status: completion, mood, streak, and the due devotional ---
memberRouter.get(
  '/journey/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const date = typeof req.query.date === 'string' && DATE_RE.test(req.query.date) ? req.query.date : null;
    const asOf = date ?? requireLocalDate(req.query.today ?? '', 'today');

    const events = await loadStreakEvents(req.user.id);
    const result = recomputeStreak({ ...events, asOf });

    const [completionRows, moodRows, devotionalRows] = await Promise.all([
      query('SELECT * FROM journey_completions WHERE user_id = ? AND local_date = ?', [req.user.id, asOf]),
      query('SELECT * FROM mood_entries WHERE user_id = ? AND local_date = ?', [req.user.id, asOf]),
      query(
        `SELECT * FROM devotionals WHERE status = 'published' AND publish_at IS NOT NULL AND publish_at <= ?
          ORDER BY publish_at DESC, created_at DESC LIMIT 1`,
        [nowIso()],
      ),
    ]);

    res.json({
      date: asOf,
      completion: completionRows.length
        ? { date: completionRows[0].local_date, completedAtUtc: completionRows[0].completed_at_utc, source: completionRows[0].source }
        : null,
      mood: moodRows.length ? moodToApi(moodRows[0]) : null,
      streak: streakView(
        result,
        (events.graceUses ?? [])
          .filter((day) => day <= asOf && day >= addDays(asOf, -89))
          .sort()
          .slice(-90),
      ),
      devotional: devotionalRows.length ? devotionalToApi(devotionalRows[0]) : null,
    });
  }),
);

// --- Journal export: read-only, never locked (anti-Glorify commitment) ---
function csvField(value) {
  const text = String(value ?? '');
  const escaped = /["\n,]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  return /^[=+\-@]/.test(escaped) ? `'${escaped}` : escaped;
}

memberRouter.get(
  '/journal/export',
  requireAuth,
  asyncHandler(async (req, res) => {
    const format = (req.query.format ?? 'json').toString() === 'csv' ? 'csv' : 'json';
    const scope = ['journal', 'notes'].includes((req.query.type ?? '').toString()) ? req.query.type.toString() : 'all';

    const [journalRows, noteRows] = await Promise.all([
      scope === 'notes'
        ? Promise.resolve([])
        : query('SELECT * FROM journal_entries WHERE user_id = ? ORDER BY journey_date ASC', [req.user.id]),
      scope === 'journal'
        ? Promise.resolve([])
        : query('SELECT * FROM notes WHERE user_id = ? ORDER BY updated_at ASC', [req.user.id]),
    ]);

    const stamp = new Date().toISOString().slice(0, 10);

    if (format === 'csv') {
      const lines = [];
      if (scope !== 'notes') {
        lines.push('type,date,prompt,entry,devotional_id,updated_at');
        for (const r of journalRows)
          lines.push([csvField('journal'), csvField(r.journey_date), csvField(r.prompt), csvField(r.body), csvField(r.devotional_id), csvField(r.updated_at)].join(','));
      }
      if (scope !== 'journal') {
        lines.push('type,note_id,title,body,kind,updated_at');
        for (const r of noteRows)
          lines.push([csvField('note'), csvField(r.id), csvField(r.title), csvField(r.body), csvField(r.kind), csvField(r.updated_at)].join(','));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="beacon-journal-${stamp}.csv"`);
      return res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
    }

    res.setHeader('Content-Disposition', `attachment; filename="beacon-journal-${stamp}.json"`);
    res.json({
      exportedAt: nowIso(),
      yourReflectionsAreYours: true,
      journal: journalRows.map((r) => ({
        date: r.journey_date,
        devotionalId: r.devotional_id,
        prompt: r.prompt ?? '',
        body: r.body ?? '',
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
      notes: noteRows.map((r) => ({
        id: r.id,
        title: r.title,
        body: r.body ?? '',
        kind: r.kind,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      })),
    });
  }),
);

// api.bible `content-type=json` returns a node tree in which scripture text
// lives in {type:'text'} nodes carrying attrs.verseId (e.g. "JHN.3.16"); the
// printed verse number is a sibling node without a verseId. Walk the tree,
// group text by verseId, and produce per-verse rows the app can cache and
// render verse-by-verse.
function parseApiBibleJson(data) {
  const verses = [];
  const index = new Map();
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const verseId = node?.attrs?.verseId;
    const isText = node.type === 'text' && typeof node.text === 'string';
    if (isText && verseId) {
      const number = Number(String(verseId).split('.').pop());
      if (Number.isInteger(number) && number > 0) {
        let entry = index.get(number);
        if (!entry) {
          entry = { verse: number, text: '' };
          index.set(number, entry);
          verses.push(entry);
        }
        entry.text = `${entry.text} ${node.text}`.replace(/\s+/g, ' ').trim();
      }
    }
    for (const item of node.items ?? []) walk(item);
  }
  walk(data?.content);
  verses.sort((a, b) => a.verse - b.verse);
  if (!verses.length) return null;
  const text = verses.map((verse) => `${verse.verse} ${verse.text}`).join(' ');
  return { verses, text };
}

// The cache stores the per-verse JSON (so passages can be re-served offline
// and verse-aligned); rows written by the older text-only proxy stay readable.
function parseCachedPassage(content) {
  if (typeof content !== 'string' || !content) return null;
  try {
    const parsed = JSON.parse(content);
    if (Array.isArray(parsed?.verses) && parsed.verses.length) {
      return {
        verses: parsed.verses,
        text: parsed.verses.map((verse) => `${verse.verse} ${verse.text}`).join(' '),
      };
    }
  } catch {
    // legacy plain-text row
  }
  return { verses: null, text: content };
}

// --- Journal: one editable reflection per journey day, autosaved, device-first ---
// Last-write-wins per (user, journey_date): if the server copy is newer, the
// client adopts it. The notepad (notes) is never touched from here.
memberRouter.put(
  '/journey/journal',
  requireAuth,
  asyncHandler(async (req, res) => {
    const journeyDate = requireLocalDate(req.body?.journeyDate, 'journeyDate');
    const devotionalId = cleanText(req.body?.devotionalId, 64);
    const prompt = cleanText(req.body?.prompt, 2000);
    const body = cleanText(req.body?.body, 50000);
    const clientUpdatedAt = typeof req.body?.updatedAt === 'string' ? req.body.updatedAt : '';
    if (!clientUpdatedAt || Number.isNaN(new Date(clientUpdatedAt).getTime()))
      throw new ApiError(400, 'Include the time this draft was last edited.', 'UPDATED_AT_REQUIRED');

    const existing = await query('SELECT * FROM journal_entries WHERE user_id = ? AND journey_date = ?', [
      req.user.id,
      journeyDate,
    ]);
    if (existing.length && existing[0].updated_at >= clientUpdatedAt) {
      const row = existing[0];
      return res.json({
        status: 'server_newer',
        entry: {
          journeyDate: row.journey_date,
          devotionalId: row.devotional_id,
          prompt: row.prompt ?? '',
          body: row.body ?? '',
          updatedAt: row.updated_at,
        },
      });
    }

    const at = nowIso();
    if (existing.length) {
      await exec(
        `UPDATE journal_entries SET devotional_id = ?, prompt = ?, body = ?, updated_at = ?
          WHERE user_id = ? AND journey_date = ?`,
        [devotionalId, prompt, body, clientUpdatedAt, req.user.id, journeyDate],
      );
    } else {
      await exec(
        `INSERT INTO journal_entries (user_id, journey_date, id, devotional_id, prompt, body, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [req.user.id, journeyDate, uuid(), devotionalId, prompt, body, at, clientUpdatedAt],
      );
    }
    res.json({
      status: 'saved',
      entry: {
        journeyDate,
        devotionalId,
        prompt,
        body,
        updatedAt: clientUpdatedAt,
      },
    });
  }),
);

// --- Bible passage proxy: licensed NIV via API.BIBLE, cached server-side ---
const BIBLE_CACHE_DAYS = 60;

memberRouter.get(
  '/bible/passage',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!config.bible.apiKey)
      throw new ApiError(503, 'Scripture delivery is not configured yet. Please try again later.', 'BIBLE_NOT_CONFIGURED');

    const requested = String(req.query.translation ?? 'appniv');
    const meta = config.bible.versions[requested];
    if (!meta) throw new ApiError(400, 'That translation is not available.', 'TRANSLATION_UNKNOWN');
    if (!meta.bibleId)
      throw new ApiError(
        503,
        'That translation is not provisioned yet. Please try again later.',
        'BIBLE_NOT_PROVISIONED',
      );
    const translation = requested;

    const bookId = clampInt(req.query.bookId, 1, 66, 0);
    if (!bookId) throw new ApiError(400, 'Provide a book between 1 and 66.', 'BOOK_INVALID');
    const chapter = clampInt(req.query.chapter, 1, 176, 0);
    if (!chapter) throw new ApiError(400, 'Provide a chapter number.', 'CHAPTER_INVALID');
    const verseStart = clampInt(req.query.verseStart, 1, 176, 1);
    const verseEnd = Math.min(Math.max(clampInt(req.query.verseEnd, 1, 176, verseStart), verseStart), verseStart + 39);

    const usfm = USFM[bookId - 1];
    const refKey = `${translation}:${bookId}.${chapter}.${verseStart}-${verseEnd}`;

    const cached = await query('SELECT content, fetched_at FROM bible_cache WHERE ref_key = ?', [refKey]);
    const fromCache = parseCachedPassage(cached[0]?.content);
    if (cached.length && fromCache && daysBetween(cached[0].fetched_at.slice(0, 10), nowIso().slice(0, 10)) <= BIBLE_CACHE_DAYS) {
      return res.json({
        translation,
        reference: `${BOOK_NAMES[bookId - 1]} ${chapter}:${verseStart}${verseStart === verseEnd ? '' : '-' + verseEnd}`,
        text: fromCache.text,
        verses: fromCache.verses,
        cached: true,
      });
    }

    let parsed;
    try {
      // Some upstream editions (Amplified) reject ranged passage ids; those
      // fetch verse by verse and merge, still cached as one range below.
      const supportsRanges = meta.verseRanges !== false;
      const passageIds =
        verseStart === verseEnd || supportsRanges
          ? [
              verseStart === verseEnd
                ? `${usfm}.${chapter}.${verseStart}`
                : `${usfm}.${chapter}.${verseStart}-${usfm}.${chapter}.${verseEnd}`,
            ]
          : Array.from({ length: verseEnd - verseStart + 1 }, (_, offset) => `${usfm}.${chapter}.${verseStart + offset}`);
      const verses = [];
      for (const passageId of passageIds) {
        const url = `${config.bible.baseUrl}/v1/bibles/${encodeURIComponent(meta.bibleId)}/passages/${encodeURIComponent(passageId)}?content-type=json`;
        const response = await fetch(url, {
          headers: { 'api-key': config.bible.apiKey, accept: 'application/json' },
          signal: AbortSignal.timeout(12_000),
        });
        if (!response.ok) {
          if (response.status === 404)
            throw new ApiError(404, 'That passage is not available in this translation.', 'PASSAGE_NOT_FOUND');
          throw new Error(`api.bible responded ${response.status}`);
        }
        const payload = await response.json();
        const part = parseApiBibleJson(payload?.data);
        if (!part) throw new Error('api.bible returned an empty passage');
        verses.push(...part.verses);
      }
      verses.sort((a, b) => a.verse - b.verse);
      const text = verses.map((verse) => `${verse.verse} ${verse.text}`).join(' ');
      parsed = { text, verses };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      // Stale cache is better than an error when the network is down.
      if (fromCache) {
        return res.json({
          translation,
          reference: `${BOOK_NAMES[bookId - 1]} ${chapter}:${verseStart}${verseStart === verseEnd ? '' : '-' + verseEnd}`,
          text: fromCache.text,
          verses: fromCache.verses,
          cached: true,
          stale: true,
        });
      }
      throw new ApiError(502, 'Couldn\u2019t load that Scripture right now. Please try again shortly.', 'BIBLE_UNAVAILABLE');
    }

    const reference = `${BOOK_NAMES[bookId - 1]} ${chapter}:${verseStart}${verseStart === verseEnd ? '' : '-' + verseEnd}`;
    const at = nowIso();
    const updated = await exec('UPDATE bible_cache SET translation = ?, content = ?, fetched_at = ? WHERE ref_key = ?', [
      translation,
      JSON.stringify({ verses: parsed.verses }),
      at,
      refKey,
    ]);
    if (!updated.changes) {
      await exec('INSERT INTO bible_cache (ref_key, translation, content, fetched_at) VALUES (?, ?, ?, ?)', [
        refKey,
        translation,
        JSON.stringify({ verses: parsed.verses }),
        at,
      ]);
    }

    res.json({ translation, reference, text: parsed.text, verses: parsed.verses, cached: false });
  }),
);
