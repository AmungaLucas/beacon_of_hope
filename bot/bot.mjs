// Beacon of Hope WhatsApp bot (Nobuk-style, Baileys 7).
// A linked ministry number that sits in the church WhatsApp groups and posts:
//   1. queued broadcasts from the API (instant publishes), and
//   2. the morning devotion per group at its configured time (Africa/Nairobi),
//      with a category filter and a per-group+day dedupe.
// Reliability rules (learned the hard way):
//   - reconnect with exponential backoff (a 5s loop all day exhausts the
//     cPanel account's process cap and takes the whole site down),
//   - close the previous socket before starting a new one,
//   - on loggedOut (unlink from the phone) wipe the session and come back
//     with a fresh pairing QR automatically,
//   - a reset request file from the dashboard API does the same on demand,
//   - MySQL via a pool so overnight idle timeouts never wedge the bot.
// Run via ~/start-bot.sh (cron watchdog every 5 min).
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from 'baileys';
import { Boom } from '@hapi/boom';
import QRCode from 'qrcode';
import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const APP = '/home/cgqcqobh/dev_applications/beacon_of_hope';
const APP_TMP = path.join(APP, 'tmp');
const RESET_FLAG = path.join(APP_TMP, 'whatsapp-reset.request');
const SYNC_FLAG = path.join(APP_TMP, 'whatsapp-sync.request');
const EXIT_FLAG = path.join(APP_TMP, 'whatsapp-exit.request');
const AUTH_DIR = path.join(HERE, 'auth_info');
const QR_PATH = path.join(HERE, 'qr.png');
const LOCK_FILE = path.join(HERE, 'bot.lock');
const APP_ENV = path.join(APP, '.env');

// Single-instance guard: one exclusive lock file per live bot. A fresh lock
// (<2 min old) means another bot is running — stand down and exit (the cron
// watchdog retries in 5 min). A stale lock means its holder died: take over.
function acquireBotLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const age = Date.now() - fs.statSync(LOCK_FILE).mtimeMs;
      if (age < 120000) {
        log(`another bot holds the lock (${Math.round(age / 1000)}s old) — standing down`);
        return false;
      }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid));
    return true;
  } catch {
    return true; // filesystem hiccup: better to run than to vanish
  }
}

const env = Object.fromEntries(
  fs.readFileSync(APP_ENV, 'utf8').split(/\r?\n/)
    .filter((l) => l.includes('=') && !l.startsWith('#'))
    .map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]),
);
const DAILY_CAP = Number(env.WHATSAPP_DAILY_CAP || 100);
const NBO = 'Africa/Nairobi';
const BACKOFF_BASE = 10000;     // first retry after 10s
const BACKOFF_MAX = 5 * 60000;  // top of the curve: never faster than every 5 min

let db; // mysql pool
let sock = null;
let connected = false;
let sentToday = 0;
let sentDay = new Date().toISOString().slice(0, 10);
let coolingUntil = 0;
let reconnectDelay = BACKOFF_BASE;
let everLinked = false; // once linked this session; false again after a wipe (re-pair mode)
let lastWaActivity = Date.now(); // any connection.update refreshes this
const BOOT_AT = new Date().toISOString();
let lockOwned = false;  // this process already holds bot.lock — reconnects must not re-check it
let qrSeenAt = 0;       // last time a pairing QR was rendered (pairing in flight)
let pairGuardUntil = 0; // while set, a dashboard reset must not wipe freshly paired creds

const log = (...a) => console.log(new Date().toISOString(), '[bot]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min));

function nairobiDate() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: NBO, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function heartbeat(extra = {}) {
  try {
    fs.mkdirSync(APP_TMP, { recursive: true });
    fs.writeFileSync(
      path.join(APP_TMP, 'whatsapp-bot.json'),
      JSON.stringify({
        at: Date.now(), pid: process.pid, bootAt: BOOT_AT, linked: connected,
        connectedAt: extra.connectedAt || null, phone: extra.phone || null,
        // true while a pairing is in flight: a QR was shown recently but the
        // socket is not open yet (the scan may be completing right now).
        pairing: !connected && qrSeenAt > 0 && Date.now() - qrSeenAt < 180000,
      }),
    );
  } catch (e) {
    log('heartbeat write failed:', e.message);
  }
}

function wipeSession(reason) {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    log('session wiped:', reason);
  } catch (e) {
    log('session wipe failed:', e.message);
  }
}

async function pollQueue() {
  // Keep our single-instance lock alive (its mtime proves we are alive).
  try { fs.writeFileSync(LOCK_FILE, String(process.pid)); } catch {}
  // The dashboard/API can demand a clean shutdown: exit and let the cron
  // watchdog boot a fresh bot with current code (credentials are kept).
  if (fs.existsSync(EXIT_FLAG)) {
    try { fs.rmSync(EXIT_FLAG, { force: true }); } catch {}
    log('exit requested — shutting down for a clean watchdog restart');
    process.exit(0);
  }
  // The dashboard "Sync from WhatsApp" button writes this flag; the bot
  // re-reads the live group list and removes groups the number has left.
  if (fs.existsSync(SYNC_FLAG)) {
    try { fs.rmSync(SYNC_FLAG, { force: true }); } catch {}
    if (connected) {
      log('group re-sync requested from the dashboard');
      await syncGroups();
    }
    return;
  }
  // The dashboard "Restart bot" writes this flag; the bot closes and reopens
  // its socket WITHOUT wiping credentials (no re-scan needed).
  const RESTART_FLAG = path.join(APP_TMP, 'whatsapp-restart.request');
  if (fs.existsSync(RESTART_FLAG)) {
    try { fs.rmSync(RESTART_FLAG, { force: true }); } catch {}
    log('restart requested from the dashboard');
    connected = false;
    reconnect();
    return;
  }
  // The dashboard "Reset WhatsApp session" button writes this flag; the bot
  // picks it up here (shared filesystem IPC — no shell needed).
  if (fs.existsSync(RESET_FLAG)) {
    try { fs.rmSync(RESET_FLAG, { force: true }); } catch {}
    // A scan that just completed saves credentials and restarts the stream
    // (close code 515 — normal). During that window the dashboard still shows
    // "not linked", and a reset clicked in panic would destroy the fresh
    // pairing — exactly the "scanned fine but couldn't log in" failure. Guard it.
    if (Date.now() < pairGuardUntil) {
      log('reset ignored — a scan just completed and the session is connecting; wait ~2 min, then reset again if still stuck');
      return;
    }
    log('reset requested from the dashboard');
    connected = false;
    everLinked = false;
    heartbeat();
    wipeSession('dashboard reset');
    reconnect();
    return;
  }
  if (!connected || Date.now() < coolingUntil) return;
  const today = nairobiDate();
  if (sentDay !== today) { sentDay = today; sentToday = 0; }
  if (sentToday >= DAILY_CAP) { return; }
  const [rows] = await db.execute(
    "SELECT * FROM whatsapp_queue WHERE status = 'queued' AND attempts < 10 AND (delivery_at IS NULL OR (delivery_at <= ? AND EXISTS (SELECT 1 FROM whatsapp_groups g WHERE g.jid = whatsapp_queue.target AND g.active = 1))) ORDER BY priority DESC, COALESCE(delivery_at, created_at), created_at LIMIT 5",
    [new Date().toISOString()],
  ).catch(() => [[]]);
  for (const row of rows) {
    if (sentToday >= DAILY_CAP || Date.now() < coolingUntil) break;
    const [claim] = await db.execute(
      `UPDATE whatsapp_queue SET status = 'sending' WHERE id = ? AND status = 'queued'
        AND (delivery_at IS NULL OR (delivery_at <= ? AND EXISTS (
          SELECT 1 FROM whatsapp_groups g WHERE g.jid = whatsapp_queue.target AND g.active = 1
        )))`,
      [row.id, new Date().toISOString()],
    );
    if (!claim.affectedRows) continue;
    try {
      const [[claimed]] = await db.execute('SELECT target, text FROM whatsapp_queue WHERE id = ?', [row.id]);
      await sock.sendMessage(claimed.target, { text: claimed.text });
    } catch (e) {
      await db.execute("UPDATE whatsapp_queue SET status='queued', attempts=attempts+1, error=? WHERE id=?", [String(e?.message || e).slice(0, 300), row.id]);
      log('send failed:', e?.message);
      coolingUntil = Date.now() + 60000;
      break;
    }
    sentToday += 1;
    try {
      await db.execute("UPDATE whatsapp_queue SET status='sent', sent_at=UTC_TIMESTAMP(3), error=NULL WHERE id=?", [row.id]);
    } catch (error) {
      log('delivery accepted but queue status could not be saved:', row.id, error.message);
      break;
    }
    log('sent queued', row.kind, '→', row.target.slice(0, 22));
    await sleep(jitter(1800, 4500));
  }
}

// --- group sync: bot mirrors the groups it joins into the dashboard ---
async function syncGroups() {
  try {
    const groups = await sock.groupFetchAllParticipating();
    const list = Object.values(groups || {});
    const liveJids = [];
    for (const g of list) {
      liveJids.push(g.id);
      await db.execute(
        `INSERT INTO whatsapp_groups (id, jid, name, active, created_at, updated_at)
         VALUES (UUID(), ?, ?, 0, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
         ON DUPLICATE KEY UPDATE name = VALUES(name), updated_at = UTC_TIMESTAMP(3)`,
        [g.id, (g.subject || '').slice(0, 150)],
      );
    }
    // Groups that vanished from WhatsApp (left/removed, or rows left over from
    // an earlier linked number) are deleted, so the dashboard shows exactly
    // what the current number sees. Guarded on a non-empty live list so a
    // socket hiccup can never wipe the table.
    let removed = 0;
    if (list.length) {
      const [del] = await db.execute(
        `DELETE FROM whatsapp_groups WHERE jid NOT IN (${liveJids.map(() => '?').join(',')})`,
        liveJids,
      );
      removed = del.affectedRows;
    }
    log('group sync:', list.length, 'group(s) live —', removed, 'stale row(s) removed');
  } catch (e) {
    log('group sync failed:', e?.message);
  }
}

// --- connection lifecycle with backoff + self-healing ---
function reconnect() {
  if (sock) { try { sock.end(); } catch {} sock = null; }
  // While pairing (never linked, or just wiped) retry fast so a QR is almost
  // always on screen; once linked, back off politely to stay under the
  // hosting account's process cap.
  const cap = everLinked ? BACKOFF_MAX : 30000;
  setTimeout(() => startBot().catch((e) => log('restart failed:', e.message)), reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, cap); // 10s → 20s → 40s → … → cap
}

async function startBot() {
  // Only the initial boot contends for the lock. Reconnects reuse it: our own
  // poller refreshes the lock mtime every 20 s, so re-checking here used to
  // mistake our own lock for a rival bot and exit — leaving the dashboard QR
  // dead for up to 5 minutes until the cron watchdog rebooted.
  if (!lockOwned) {
    if (!acquireBotLock()) process.exit(0); // duplicate boot — let the watchdog sort it out
    lockOwned = true;
  }
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  sock = makeWASocket({ auth: state, version, printQRInTerminal: false, markOnlineOnConnect: false });

  // Credentials landing while a QR pairing is in flight = the phone just
  // scanned successfully. Arm the reset guard for the reconnect window.
  sock.ev.on('creds.update', () => {
    if (qrSeenAt && !connected) pairGuardUntil = Date.now() + 150000;
    saveCreds();
  });

  sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
    lastWaActivity = Date.now();
    if (qr) {
      qrSeenAt = Date.now();
      try {
        await QRCode.toFile(QR_PATH, qr, { width: 480, margin: 2 });
        log('pairing QR available — scan from the dashboard WhatsApp tab (or WhatsApp → Linked devices)');
      } catch (e) { log('qr render failed:', e.message); }
    }
    if (connection === 'open') {
      connected = true;
      everLinked = true;
      qrSeenAt = 0;
      pairGuardUntil = 0;
      reconnectDelay = BACKOFF_BASE; // healthy again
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
        // Unlinked from the phone: wipe and re-pair with a fresh QR automatically.
        everLinked = false;
        wipeSession('loggedOut (device unlinked)');
        reconnect();
      } else {
        log('disconnected (code', code, `) — retrying in ${Math.round(reconnectDelay / 1000)}s`);
        reconnect();
      }
    }
  });
}

(async () => {
  db = mysql.createPool({
    host: env.DB_HOST, user: env.DB_USER, password: env.DB_PASSWORD, database: env.DB_NAME,
    timezone: 'Z', connectionLimit: 4, waitForConnections: true,
  });
  await db.query('SELECT 1');
  log('db pool ready:', env.DB_NAME);
  heartbeat();
  await startBot();
  setInterval(() => { heartbeat(); void pollQueue().catch((error) => log('queue poll failed:', error.message)); }, 20000);
  // Self-healing watchdog: Baileys can sit in "AwaitingInitialSync, buffering
  // events" limbo after a connection-replaced storm (a TCP drop without a
  // close event never reaches our handler). If we are unlinked and NOTHING
  // has happened on the socket for 2 minutes, force a fresh connection; if we
  // stay unlinked for 15 minutes total, exit and let the cron watchdog boot a
  // clean process (credentials on disk are kept — no re-scan needed).
  setInterval(() => {
    if (connected) return;
    const silent = Date.now() - lastWaActivity;
    if (silent > 120000) {
      log(`no socket activity for ${Math.round(silent / 1000)}s while unlinked — forcing reconnect`);
      reconnect();
    }
    if (Date.now() - lastWaActivity > 15 * 60000) {
      log('unlinked for over 15 minutes — exiting for a clean watchdog restart');
      process.exit(1);
    }
  }, 30000);
  log('poller every 20s, scheduler every 60s — waiting for WhatsApp connection');
})().catch((e) => {
  console.error('[bot] fatal:', e);
  process.exit(1);
});
