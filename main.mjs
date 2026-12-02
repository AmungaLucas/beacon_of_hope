// Beacon of Hope API — startup file for the cPanel Node.js application.
// Passenger injects PORT; the app listens on it (or 3000 locally).
import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { createApp } from './src/app.js';
import { init as initDb } from './src/db.js';
import { startGivingSweep } from './src/giving.js';
import { startWhatsappFlush } from './src/whatsapp.js';
import { config } from './src/config.js';

mkdirSync('./data', { recursive: true });

// --- WhatsApp bot supervisor ---
// jailshell namespaces /proc per session (SSH, cron, cPanel Terminal each see
// only their own children), so no user-level shell can detect or stop a
// duplicate bot — and duplicates fighting over the same WhatsApp credentials
// once exhausted the account's process cap. Passenger runs this app outside
// those sandboxes, so from here the real process table is readable: if more
// than one bot is ever alive, stop all of them — the cron watchdog then boots
// exactly one fresh instance (with current code) within 5 minutes.
function superviseBot() {
  try {
    const bots = [];
    for (let pid = 1; pid < 40000; pid++) {
      if (pid === process.pid) continue;
      try { process.kill(pid, 0); } catch { continue; }
      try {
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        if (cmd.includes('bot.mjs')) bots.push(pid);
      } catch { /* unreadable (sandboxed view) — treat as invisible */ }
    }
    if (bots.length > 1) {
      console.log(`bot supervisor: ${bots.length} bot processes found (${bots.join(', ')}) — stopping all; the cron watchdog will start one`);
      for (const pid of bots) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  } catch { /* supervision must never break the app */ }
}
setInterval(superviseBot, 30000);
setTimeout(superviseBot, 5000);

await initDb();
startGivingSweep(); // re-checks pending payments against providers every 45s
startWhatsappFlush(); // delivers queued WhatsApp broadcasts every 60s
const app = await createApp();
const port = Number(process.env.PORT) || 3000;

createServer(app).listen(port, () => {
  console.log(`beacon-of-hope-api ${config.buildId} listening on :${port} (${new Date().toISOString()})`);
});
