// Beacon of Hope API — startup file for the cPanel Node.js application.
// Passenger injects PORT; the app listens on it (or 3000 locally).
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { createApp } from './src/app.js';
import { init as initDb } from './src/db.js';
import { startGivingSweep } from './src/giving.js';
import { startWhatsappFlush } from './src/whatsapp.js';
import { config } from './src/config.js';

mkdirSync('./data', { recursive: true });

await initDb();
startGivingSweep(); // re-checks pending payments against providers every 45s
startWhatsappFlush(); // delivers queued WhatsApp broadcasts every 60s
const app = await createApp();
const port = Number(process.env.PORT) || 3000;

createServer(app).listen(port, () => {
  console.log(`beacon-of-hope-api ${config.buildId} listening on :${port} (${new Date().toISOString()})`);
});
