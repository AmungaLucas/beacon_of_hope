// WhatsApp broadcasts for editorial publishes — Nobuk-style, via a Baileys bot
// (a linked ministry number that sits in the groups as a participant).
// Meta's Cloud API cannot post to normal WhatsApp groups, so delivery is done
// by the bot process (~/whatsapp-bot on the same box, under pm2): it polls the
// whatsapp_queue table, sends with human-like pacing, and syncs the groups it
// joins into whatsapp_groups. This module owns the queue, the fan-out to
// active groups, and the admin endpoints the dashboard uses. The webhook
// gateway below remains as an optional fallback for hosted services.
import { createHash } from 'node:crypto';
import { Router } from 'express';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { exec, query } from './db.js';
import { config } from './config.js';
import { ApiError, asyncHandler, cleanText, nowIso, uuid } from './util.js';
import { requireRole } from './auth.js';

const MAX_ATTEMPTS = 10;
const BOT_HEARTBEAT = path.join(process.cwd(), 'tmp', 'whatsapp-bot.json');
const BOT_QR = path.join(process.cwd(), '..', '..', 'whatsapp-bot', 'qr.png');
const BOT_RESET_FLAG = path.join(process.cwd(), 'tmp', 'whatsapp-reset.request');
const BOT_SYNC_FLAG = path.join(process.cwd(), 'tmp', 'whatsapp-sync.request');

export function whatsappConfigured() {
  return Boolean(config.whatsapp.webhookUrl && config.whatsapp.groupJid);
}

// The bot writes a heartbeat file when its WhatsApp session is connected.
export function botState() {
  try {
    const raw = JSON.parse(readFileSync(BOT_HEARTBEAT, 'utf8'));
    const age = Date.now() - (raw.at || 0);
    return { ...raw, fresh: age < 5 * 60 * 1000, ageMs: age };
  } catch {
    return { linked: false, fresh: false };
  }
}

export async function planWhatsapp(kind, record, publishAt, connection = { query }) {
  const groups = await connection.query(
    'SELECT jid, name, category, send_time FROM whatsapp_groups WHERE active = 1 ORDER BY name, jid',
  );
  const eastAfricaDate = new Date(Date.parse(publishAt) + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return groups
    .filter((group) => kind !== 'devotional' || !group.category ||
      group.category.toLowerCase() === record.category?.toLowerCase())
    .map((group) => {
      const slot = kind === 'devotional' && group.send_time
        ? new Date(`${eastAfricaDate}T${group.send_time}:00+03:00`).toISOString()
        : publishAt;
      return { target: group.jid, name: group.name || group.jid, deliveryAt: slot > publishAt ? slot : publishAt };
    });
}

export function whatsappPlanToken(plan) {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

export async function queueWhatsapp(connection, kind, record, publishAt, plan) {
  const text = kind === 'devotional' ? devotionalBroadcast(record) : inspirationBroadcast(record);
  const deliveries = plan.map((row) => ({
    ...row,
    key: whatsappPlanToken([kind, record.id, publishAt, row.target, row.deliveryAt]),
  }));
  const keys = deliveries.map(({ key }) => key);
  // Preserve the row and any priority override when the same plan is confirmed again.
  const retained = keys.length ? ` AND dedupe_key NOT IN (${keys.map(() => '?').join(',')})` : '';
  await connection.exec(
    "DELETE FROM whatsapp_queue WHERE kind = ? AND content_id = ? AND status = 'queued'" + retained,
    [kind, record.id, ...keys],
  );
  for (const { target, deliveryAt, key } of deliveries) {
    const alreadyDispatched = await connection.query(
      "SELECT id FROM whatsapp_queue WHERE target = ? AND ((kind = ? AND content_id = ? AND status IN ('sent', 'sending')) OR dedupe_key = ?) LIMIT 1",
      [target, kind, record.id, `${record.id}:${publishAt}:${target}`],
    );
    if (alreadyDispatched.length) continue;
    try {
      await connection.exec(
        `INSERT INTO whatsapp_queue
          (id, kind, target, text, status, attempts, dedupe_key, created_at, delivery_at, content_id, content_title)
          VALUES (?, ?, ?, ?, 'queued', 0, ?, ?, ?, ?, ?)`,
        [uuid(), kind, target, text, key, nowIso(), deliveryAt, record.id, record.title_en ?? record.title],
      );
    } catch (error) {
      if (!String(error?.message || '').includes('UNIQUE') && error?.code !== 'ER_DUP_ENTRY') throw error;
    }
  }
}

async function deliver(row) {
  const response = await fetch(config.whatsapp.webhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(config.whatsapp.apiToken ? { Authorization: `Bearer ${config.whatsapp.apiToken}` } : {}),
    },
    body: JSON.stringify({ group: row.target, text: row.text, kind: row.kind, id: row.id }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`gateway ${response.status}`);
}

// Optional webhook-gateway flusher (hosted services). The Baileys bot does the
// day-to-day delivery; this only runs when a webhook is explicitly configured.
let flushing = false;
export async function flushWhatsappQueue(limit = 5) {
  if (flushing || !whatsappConfigured()) return { sent: 0, tried: 0 };
  flushing = true;
  let sent = 0;
  let tried = 0;
  try {
    const rows = await query(
      `SELECT * FROM whatsapp_queue WHERE status = 'queued' AND attempts < ? AND (delivery_at IS NULL OR (delivery_at <= ? AND EXISTS (SELECT 1 FROM whatsapp_groups g WHERE g.jid = whatsapp_queue.target AND g.active = 1))) ORDER BY priority DESC, COALESCE(delivery_at, created_at), created_at LIMIT ?`,
      [MAX_ATTEMPTS, nowIso(), limit],
    );
    for (const row of rows) {
      const claim = await exec(
        `UPDATE whatsapp_queue SET status = 'sending' WHERE id = ? AND status = 'queued'
        AND (delivery_at IS NULL OR (delivery_at <= ? AND EXISTS (
          SELECT 1 FROM whatsapp_groups g WHERE g.jid = whatsapp_queue.target AND g.active = 1
        )))`,
        [row.id, nowIso()],
      );
      if (!claim.changes) continue;
      tried += 1;
      try {
        const [claimed] = await query('SELECT * FROM whatsapp_queue WHERE id = ?', [row.id]);
        await deliver(claimed);
      } catch (error) {
        await exec(`UPDATE whatsapp_queue SET status = 'queued', attempts = attempts + 1, error = ? WHERE id = ?`, [
          String(error?.message || error).slice(0, 300),
          row.id,
        ]);
        continue;
      }
      await exec("UPDATE whatsapp_queue SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?", [nowIso(), row.id]);
      sent += 1;
    }
  } catch {
    // DB hiccup: retried on the next tick.
  } finally {
    flushing = false;
  }
  return { sent, tried };
}

export function startWhatsappFlush() {
  setInterval(() => void flushWhatsappQueue(), 60000);
}

// --- Broadcast texts (Nobuk-style: bold title, short body, app footer) ---
function appLink() {
  const base = (config.appUrl || '').replace(/\/+$/, '');
  return base ? `${base}/?ref=whatsapp` : '';
}

export function devotionalBroadcast(row) {
  return [
    '🌅 *Beacon of Hope — Daily Devotion*',
    '',
    `*${row.title_en}*`,
    row.subtitle_en ? `_${row.subtitle_en}_` : '',
    '',
    (row.reflection_en ?? '').split(/\r?\n/).slice(0, 3).join(' ').slice(0, 260),
    '',
    `*Application:* ${(row.application_en ?? '').slice(0, 160)}`,
    '',
    `*Prayer:* ${(row.prayer_en ?? '').slice(0, 140)}`,
    '',
    row.title_sw ? `— ${row.title_sw} —` : '',
    appLink() ? `📖 Read the full devotion: ${appLink()}` : `📖 Read the full devotion in the Beacon of Hope app 🙏`,
  ]
    .filter((line) => line !== '')
    .join('\n');
}

export function inspirationBroadcast(row) {
  return [
    '🎬 *Beacon of Hope — New Inspiration*',
    '',
    `*${row.title}*`,
    row.description ? String(row.description).slice(0, 200) : '',
    '',
    row.url,
    row.title_sw ? `— ${row.title_sw} —` : '',
    appLink() ? `🙏 More in the app: ${appLink()}` : '',
  ]
    .filter((line) => line !== '')
    .join('\n');
}

// --- Admin endpoints for the dashboard ---
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export const whatsappRouter = Router();
whatsappRouter.use(requireRole('admin'));

whatsappRouter.get(
  '/whatsapp',
  asyncHandler(async (_req, res) => {
    const rows = await query(
      `SELECT q.*, g.name AS group_name, g.active AS group_active FROM whatsapp_queue q
        LEFT JOIN whatsapp_groups g ON g.jid = q.target
        ORDER BY CASE WHEN q.status IN ('queued', 'sending') THEN 0 ELSE 1 END,
          CASE WHEN q.status = 'queued' THEN COALESCE(q.delivery_at, q.created_at) END,
          q.created_at DESC LIMIT 100`,
    );
    const bot = botState();
    res.json({
      configured: whatsappConfigured(),
      bot: { linked: bot.fresh, connectedAt: bot.connectedAt || null, phone: bot.phone || null },
      items: rows,
    });
  }),
);

// Pairing QR for the dashboard: served only while the bot is NOT linked, so a
// linked session never exposes a scannable credential. A QR older than ~90 s
// has expired on WhatsApp's side (Baileys rotates them every 20-60 s) — hide
// stale ones instead of showing an unscannable code between bot retries.
whatsappRouter.get(
  '/whatsapp/qr',
  asyncHandler(async (_req, res) => {
    const bot = botState();
    let qr = null;
    let stale = false;
    if (!bot.linked) {
      try {
        const age = Date.now() - statSync(BOT_QR).mtimeMs;
        if (age < 90000) qr = readFileSync(BOT_QR).toString('base64');
        else stale = true;
      } catch { qr = null; }
    }
    res.json({
      linked: Boolean(bot.linked),
      fresh: Boolean(bot.fresh),
      connectedAt: bot.connectedAt || null,
      phone: bot.phone || null,
      qr,
      stale,
    });
  }),
);

// Dashboard "Reset WhatsApp session": leaves a flag file the bot consumes
// within 20 s (shared filesystem IPC) — it wipes auth_info and re-pairs.
whatsappRouter.post(
  '/whatsapp/reset',
  asyncHandler(async (_req, res) => {
    try {
      writeFileSync(BOT_RESET_FLAG, String(Date.now()));
      res.json({ ok: true, note: 'The bot will reset its session and show a fresh QR within 20 seconds.' });
    } catch (e) {
      throw new ApiError(503, 'Could not reach the bot (is it running?): ' + e.message, 'BOT_UNREACHABLE');
    }
  }),
);

// Re-sync trigger: leaves a flag file the bot consumes within 20 s — it
// re-reads the live group list from WhatsApp and removes anything the number
// has left (shared filesystem IPC, no shell needed).
whatsappRouter.post(
  '/whatsapp/groups/sync',
  asyncHandler(async (_req, res) => {
    try {
      writeFileSync(BOT_SYNC_FLAG, String(Date.now()));
      res.json({ ok: true, note: 'Sync queued — the list refreshes within 20 seconds (bot must be linked).' });
    } catch (e) {
      throw new ApiError(503, 'Could not reach the bot (is it running?): ' + e.message, 'BOT_UNREACHABLE');
    }
  }),
);

const TARGET_RE = /^\d+(-\d+)?@g\.us$|^\d+@s\.whatsapp\.net$/;

// One-off delivery check: queues a short test message to the chosen group.
// The bot picks it up from the queue within ~20 s and reports back in-group.
whatsappRouter.post(
  '/whatsapp/test-send',
  asyncHandler(async (req, res) => {
    const target = String(req.body?.target || '').trim();
    if (!TARGET_RE.test(target)) throw new ApiError(400, 'Pick a group from the list first.', 'TARGET_INVALID');
    const name = cleanText(req.body?.name, 100);
    const text = `✅ *Beacon of Hope bot test*${name ? ` — ${name}` : ''}\nDelivery works. Publishes to this group will arrive from the dashboard.`;
    const id = uuid();
    await exec(
      `INSERT INTO whatsapp_queue (id, kind, target, text, status, attempts, error, dedupe_key, created_at, sent_at)
       VALUES (?, 'test', ?, ?, 'queued', 0, NULL, NULL, ?, NULL)`,
      [id, target, text, nowIso()],
    );
    res.json({ ok: true, id, note: 'Test queued — it lands in the group within ~20 seconds (bot must be linked).' });
  }),
);

whatsappRouter.get(
  '/whatsapp/groups',
  asyncHandler(async (_req, res) => {
    const bot = botState();
    const rows = await query(
      'SELECT id, jid, name, category, send_time AS sendTime, active, updated_at FROM whatsapp_groups ORDER BY active DESC, name ASC',
    );
    // While the bot has a live session, any row its last connect-sync did not
    // touch is not in the real group list (left the group, or left over from
    // an earlier linked number) — hide it so the dashboard mirrors WhatsApp.
    // Newer bot code deletes such rows outright; this filter keeps the list
    // honest even while an older bot process is still running. Enabled rows
    // always stay visible (user intent wins; failed sends surface in the queue).
    let items = rows;
    if (bot.fresh && bot.connectedAt) {
      const cutoff = Number(bot.connectedAt) - 5000;
      items = rows.filter((r) => {
        if (r.active) return true;
        const raw = String(r.updated_at);
        const t = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
        return Number.isNaN(t) ? true : t >= cutoff;
      });
    }
    res.json({ items, bot: { linked: bot.fresh } });
  }),
);

whatsappRouter.put(
  '/whatsapp/groups/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id FROM whatsapp_groups WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That group is not on the list.', 'NOT_FOUND');
    const name = cleanText(req.body?.name, 100);
    const category = cleanText(req.body?.category, 60);
    const sendTime = req.body?.sendTime ? String(req.body.sendTime).trim() : null;
    if (sendTime && !TIME_RE.test(sendTime))
      throw new ApiError(400, 'Daily time must be HH:MM (24-hour), e.g. 06:00.', 'TIME_INVALID');
    const active = req.body?.active ? 1 : 0;
    await exec(
      'UPDATE whatsapp_groups SET name = ?, category = ?, send_time = ?, active = ?, updated_at = ? WHERE id = ?',
      [name, category, sendTime, active, nowIso(), req.params.id],
    );
    res.json({ ok: true });
  }),
);

whatsappRouter.post(
  '/whatsapp/flush',
  asyncHandler(async (_req, res) => {
    const bumped = await exec(
      `UPDATE whatsapp_queue SET attempts = 0, error = NULL
        WHERE status = 'queued' AND attempts > 0 AND (delivery_at IS NULL OR delivery_at <= ?)`,
      [nowIso()],
    );
    const note = bumped.affectedRows || bumped.changes || 0;
    const delivered = whatsappConfigured() ? await flushWhatsappQueue(10) : { sent: 0 };
    res.json({
      ok: true,
      sent: delivered.sent,
      tried: note,
      note: note
        ? `${note} broadcast${note === 1 ? '' : 's'} reset for retry.`
        : 'Nothing stuck in the queue right now.',
    });
  }),
);

// Promote the existing delivery row so its original schedule cannot send again.
whatsappRouter.post(
  '/whatsapp/queue/:id/dispatch',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id, status FROM whatsapp_queue WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That queued broadcast was not found.', 'NOT_FOUND');
    if (rows[0].status !== 'queued')
      throw new ApiError(409, 'Only a pending delivery can be dispatched.', 'NOT_QUEUED');
    const changed = await exec(
      `UPDATE whatsapp_queue SET attempts = 0, error = NULL, priority = 1,
        delivery_at = CASE WHEN delivery_at IS NULL THEN NULL ELSE ? END
        WHERE id = ? AND status = 'queued'`,
      [nowIso(), req.params.id],
    );
    if (!changed.changes) throw new ApiError(409, 'Delivery is already in progress.', 'NOT_QUEUED');
    res.json({
      ok: true,
      note: 'Marked for priority dispatch when delivery is available.',
    });
  }),
);

// Edit a queued broadcast before the bot picks it up. Only rows that are still
// queued may change; sent rows stay untouched for the record.
whatsappRouter.patch(
  '/whatsapp/queue/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id, status FROM whatsapp_queue WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That queued broadcast was not found.', 'NOT_FOUND');
    if (rows[0].status !== 'queued')
      throw new ApiError(409, 'This broadcast already went out — only queued ones can be edited.', 'NOT_QUEUED');
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 3500)
      throw new ApiError(400, 'Write the message first (up to 3500 characters).', 'TEXT_INVALID');
    if (req.body?.target !== undefined) {
      const target = String(req.body.target).trim();
      if (!TARGET_RE.test(target))
        throw new ApiError(400, 'Pick a group from the list first.', 'TARGET_INVALID');
      await exec('UPDATE whatsapp_queue SET text = ?, target = ? WHERE id = ?', [text, target, req.params.id]);
    } else {
      await exec('UPDATE whatsapp_queue SET text = ? WHERE id = ?', [text, req.params.id]);
    }
    res.json({ ok: true });
  }),
);

// Remove a queued broadcast the dashboard no longer wants to send.
whatsappRouter.delete(
  '/whatsapp/queue/:id',
  asyncHandler(async (req, res) => {
    const rows = await query('SELECT id, status FROM whatsapp_queue WHERE id = ?', [req.params.id]);
    if (!rows.length) throw new ApiError(404, 'That queued broadcast was not found.', 'NOT_FOUND');
    if (rows[0].status !== 'queued')
      throw new ApiError(409, 'Already-sent broadcasts stay for the record — only queued ones can be removed.', 'NOT_QUEUED');
    await exec("DELETE FROM whatsapp_queue WHERE id = ? AND status = 'queued'", [req.params.id]);
    res.json({ ok: true });
  }),
);
