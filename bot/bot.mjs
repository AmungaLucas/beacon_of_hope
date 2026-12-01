// Beacon of Hope WhatsApp bot (Nobuk-style, Baileys 7).
// A linked ministry number that sits in the church WhatsApp groups and posts:
//   1. queued broadcasts from the API (instant publishes), and
//   2. the morning devotion per group at its configured time (Africa/Nairobi),
//      with a category filter and a per-group+day dedupe.
// Anti-ban: jittered human-like pacing, a daily send cap, 60s cool-down after
// errors, and no retry storms (attempts are capped in the DB).
// Run under pm2:  npx pm2 start bot.mjs --name boh-whatsapp
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from 'baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const APP = '/home/cgqcqobh/dev_applications/beacon_of_hope';
const APP_TMP = path.join(APP, 'tmp');
const AUTH_DIR = path.join(HERE, 'auth_info');
const QR_PATH = path.join(HERE, 'qr.png');
const APP_ENV = path.join(APP, '.env');

// --- config from the app's .env (same DB the API uses) ---
const env = Object.fromEntries(
  fs.readFileSync(APP_ENV, 'utf8').split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
);
const APP_URL = (env.APP_URL || '').replace(/\/+$/, '');
const DAILY_CAP = Number(env.WHATSAPP_DAILY_CAP || 100);
const NBO = 'Africa/Nairobi';

let db;
let sock = null;
let connected = false;
let sentToday = 0;
let sentDay = new Date().toISOString().slice(0, 10);
let coolingUntil = 0;

const log = (...a) => console.log(new Date().toISOString(), '[bot]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min));

function nairobiNow() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: NBO, hour12: false, hour: '2-digit', minute: '2-digit' }).format(new Date());
  return parts; // "HH:MM"
}
function nairobiDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: NBO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function heartbeat(extra = {}) {
  try {
    fs.mkdirSync(APP_TMP, { recursive: true });
    fs.writeFileSync(
      path.join(APP_TMP, 'whatsapp-bot.json'),
      JSON.stringify({ at: Date.now(), linked: connected, connectedAt: extra.connectedAt || null, phone: extra.phone || null }),
    );
  } catch (e) {
    log('heartbeat write failed:', e.message);
  }
}

// --- broadcast text (same Nobuk-style format as the API module) ---
function devotionalBroadcast(row) {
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
    APP_URL ? `📖 Read the full devotion: ${APP_URL}/?ref=whatsapp` : '📖 Read the full devotion in the Beacon of Hope app 🙏',
  ].filter((l) => l !== '').join('\n');
}

// --- queue worker: instant publishes ---
async function pollQueue() {
  if (!connected || Date.now() < coolingUntil) return;
  if (sentToday >= DAILY_CAP) { log('daily cap reached; pausing sends'); return; }
  const [rows] = await db.execute(
    "SELECT * FROM whatsapp_queue WHERE status = 'queued' AND attempts < 10 ORDER BY created_at ASC LIMIT 5",
  ).catch(() => [[]]);
  for (const row of rows) {
    try {
      await sock.sendMessage(row.target, { text: row.text });
      await db.execute("UPDATE whatsapp_queue SET status='sent', sent_at=UTC_TIMESTAMP(3), error=NULL WHERE id=?", [row.id]);
      sentToday += 1;
      log('sent queued', row.kind, '→', row.target.slice(0, 22));
    } catch (e) {
      await db.execute('UPDATE whatsapp_queue SET attempts=attempts+1, error=? WHERE id=?', [String(e?.message || e).slice(0, 300), row.id]);
      log('send failed:', e?.message);
      coolingUntil = Date.now() + 60000; // cool down after any send error
    }
    await sleep(jitter(1800, 4500));
  }
}

// --- morning scheduler: per-group time, category filter, per-day dedupe ---
async function scheduledPosts() {
  if (!connected) return;
  const now = nairobiNow();
  const today = nairobiDate();
  if (sentDay !== today) { sentDay = today; sentToday = 0; }
  const [groups] = await db.execute('SELECT id, jid, name, category, send_time FROM whatsapp_groups WHERE active = 1 AND send_time IS NOT NULL').catch(() => [[]]);
  for (const g of groups) {
    if (g.send_time > now) continue; // not time yet (fires any minute after)
    const [dupe] = await db.execute('SELECT id FROM whatsapp_queue WHERE dedupe_key = ?', [`daily:${g.jid}:${today}`]);
    if (dupe.length) continue;
    const [dev] = await db.execute(
      `SELECT * FROM devotionals WHERE status='published' AND publish_at <= UTC_TIMESTAMP(3)
        ${g.category ? "AND LOWER(category) = LOWER('" + g.category.replace(/'/g, '') + "')" : ''}
        ORDER BY publish_at DESC LIMIT 1`,
    );
    if (!dev.length) { continue; }
    const d = dev[0];
    try {
      await sock.sendMessage(g.jid, { text: devotionalBroadcast(d) });
      await db.execute(
        `INSERT IGNORE INTO whatsapp_queue (id, kind, target, text, status, attempts, error, dedupe_key, created_at, sent_at)
         VALUES (UUID(), 'devotional-daily', ?, ?, 'sent', 0, NULL, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
        [g.jid, devotionalBroadcast(d), `daily:${g.jid}:${today}`],
      );
      sentToday += 1;
      log('daily post →', g.name || g.jid.slice(0, 22), `(${g.send_time}, cat: ${g.category || 'all'})`);
    } catch (e) {
      // Log only: the next minute tick retries naturally (no dedupe row yet).
      log('daily post failed:', e?.message);
    }
    await sleep(jitter(1800, 4500));
  }
}

// --- group sync: bot mirrors the groups it joins into the dashboard ---
async function syncGroups() {
  try {
    const groups = await sock.groupFetchAllParticipating();
    const list = Object.values(groups || {});
    for (const g of list) {
      await db.execute(
        `INSERT IGNORE INTO whatsapp_groups (id, jid, name, active, created_at, updated_at)
         VALUES (UUID(), ?, ?, 0, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))`,
        [g.id, (g.subject || '').slice(0, 150)],
      );
    }
    log('group sync:', list.length, 'group(s) mirrored to the dashboard');
  } catch (e) {
    log('group sync failed:', e?.message);
  }
}

// --- connection lifecycle ---
async function startBot() {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  sock = makeWASocket({ auth: state, version, printQRInTerminal: false, markOnlineOnConnect: false });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      try {
        await QRCode.toFile(QR_PATH, qr, { width: 480, margin: 2 });
        const ascii = await QRCode.toString(qr, { type: 'terminal', small: true });
        console.log(ascii);
        log('NEW pairing QR saved to', QR_PATH, '— scan it: WhatsApp → Linked devices → Link a device');
      } catch (e) { log('qr render failed:', e.message); }
    }
    if (connection === 'open') {
      connected = true;
      const phone = sock.user?.id?.split(':')[0] || null;
      log('✅ connected as', phone);
      heartbeat({ connectedAt: new Date().toISOString(), phone });
      await syncGroups();
    }
    if (connection === 'close') {
      connected = false;
      heartbeat();
      const code = new Boom(lastDisconnect?.error)?.output?.statusCode;
      if (code === DisconnectReason.loggedOut) {
        log('logged out — delete auth_info/ and re-pair (rm -rf ~/whatsapp-bot/auth_info && npx pm2 restart boh-whatsapp)');
      } else {
        log('disconnected (code', code, ') — reconnecting in 5s');
        await sleep(5000);
        startBot();
      }
    }
  });

  // Fallback discovery: log any group the bot hears from.
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const m of messages) {
      if (m.key?.remoteJid?.endsWith('@g.us')) {
        log('group seen:', m.key.remoteJid);
      }
    }
  });
}

(async () => {
  db = await mysql.createConnection({
    host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    timezone: 'Z',
  });
  log('db connected:', env.DB_NAME);
  heartbeat();
  await startBot();
  setInterval(() => { heartbeat(); void pollQueue(); }, 20000);
  setInterval(() => void scheduledPosts(), 60000);
  log('poller every 20s, scheduler every 60s — waiting for WhatsApp connection');
})().catch((e) => {
  console.error('[bot] fatal:', e);
  process.exit(1);
});
