// Starts the API on process.env.PORT (used by the contract test suite).
import { mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { init as initDb, dbDialect } from '../src/db.js';
import { runMigrations } from '../src/migrate.js';

mkdirSync('./data', { recursive: true });
await initDb();
const dbModule = await import('../src/db.js');
await runMigrations(dbModule.query, dbModule.exec);
const app = await createApp();
const port = Number(process.env.PORT) || 4310;
createServer(app).listen(port, () => {
  console.log(`test-api ready on ${port} (${dbDialect})`);
});
