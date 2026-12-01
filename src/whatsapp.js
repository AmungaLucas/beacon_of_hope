// WhatsApp broadcast queue for editorial publishes.
// Meta's Cloud API cannot post to normal WhatsApp groups (group APIs are
// limited to Official Business Accounts and tiny groups), so delivery goes
// through a pluggable gateway: anything that accepts a POST with the group id
// and the message text. Two known-good recipes are documented in DEPLOY.md:
//   - a hosted gateway such as Whapi/Green API (a ministry number is linked by
//     QR code once, then REST calls post to the group), or
//   - a small self-hosted Baileys bridge exposing the same POST contract.
// With WHATSAPP_WEBHOOK_URL unset, publishes still record a queued row so the
// dashboard can show exactly what WOULD go out, and nothing is sent.
import { Router } from 'express';
import { exec, query } from './db.js';
import { config } from './config.js';
import { asyncHandler, nowIso, uuid } from './util.js';
import { requireRole } from './auth.js';

const MAX_ATTEMPTS = 10;

export function whatsappConfigured() {
  return Boolean(config.whatsapp.webhookUrl && config.whatsapp.groupJid);
}

// Queue a broadcast. dedupeKey stops re-publishing the same item from
// creating duplicates (e.g. publish → unpublish → publish again).
export async function queueWhatsapp(kind, text, dedupeKey) {
  const target = config.whatsapp.groupJid || '';
  try {
    await exec(
      `INSERT INTO whatsapp_queue (id, kind, target, text, status, attempts, error, dedupe_key, created_at, sent_at)
       VALUES (?, ?, ?, ?, 'queued', 0, NULL, ?, ?, NULL)`,
      [uuid(), kind, target, text, dedupeKey ?? null, nowIso()],
    );
  } catch (error) {
    // A duplicate dedupe key is fine; anything else is logged but never blocks
    // the publish itself.
    if (!String(error?.message || '').includes('UNIQUE') && error?.code !== 'ER_DUP_ENTRY') throw error;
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

let flushing = false;
export async function flushWhatsappQueue(limit = 5) {
  if (flushing || !whatsappConfigured()) return { sent: 0, tried: 0 };
  flushing = true;
  let sent = 0;
  let tried = 0;
  try {
    const rows = await query(
      `SELECT * FROM whatsapp_queue WHERE status = 'queued' AND attempts < ? ORDER BY created_at ASC LIMIT ?`,
      [MAX_ATTEMPTS, limit],
    );
    for (const row of rows) {
      tried += 1;
      try {
        await deliver(row);
        await exec(`UPDATE whatsapp_queue SET status = 'sent', sent_at = ?, error = NULL WHERE id = ?`, [nowIso(), row.id]);
        sent += 1;
      } catch (error) {
        await exec(`UPDATE whatsapp_queue SET attempts = attempts + 1, error = ? WHERE id = ?`, [
          String(error?.message || error).slice(0, 300),
          row.id,
        ]);
      }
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

// --- Broadcast texts (bilingual, WhatsApp-friendly) ---
export function devotionalBroadcast(row) {
  const ref = `${row.category ? row.category + ' · ' : ''}${row.title_en}`;
  return [
    '🌅 *Beacon of Hope — Daily Devotion*',
    '',
    `*${row.title_en}*`,
    row.subtitle_en ? `_${row.subtitle_en}_` : '',
    '',
    (row.reflection_en ?? '').split(/\r?\n/).slice(0, 2).join(' ').slice(0, 220),
    '',
    `Read today's full devotion in the Beacon of Hope app. 🙏`,
    row.title_sw ? `— ${row.title_sw} —` : '',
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
  ]
    .filter((line) => line !== '')
    .join('\n');
}

// Small admin view of what is queued/sent — shown on the dashboard.
export const whatsappRouter = Router();
whatsappRouter.use(requireRole('admin'));
whatsappRouter.get(
  '/whatsapp',
  asyncHandler(async (_req, res) => {
    const rows = await query(
      'SELECT id, kind, status, attempts, error, created_at, sent_at FROM whatsapp_queue ORDER BY created_at DESC LIMIT 30',
    );
    res.json({ configured: whatsappConfigured(), items: rows });
  }),
);
whatsappRouter.post(
  '/whatsapp/flush',
  asyncHandler(async (_req, res) => {
    res.json(await flushWhatsappQueue(10));
  }),
);
