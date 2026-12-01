// Creates the database schema (idempotent: safe to run on every deploy).
// Usage: DB_DIALECT=mysql node scripts/migrate.js   (config comes from .env)
import { init as initDb, dbDialect } from '../src/db.js';
import { config } from '../src/config.js';
import { runMigrations, listTables } from '../src/migrate.js';

await initDb();
const { query, exec } = await import('../src/db.js');
await runMigrations(query, exec);
const tables = await listTables(query);
console.log(`migrations applied (${dbDialect}); tables: ${tables.map((t) => t.name).join(', ')}`);
console.log(`database: ${dbDialect === 'mysql' ? config.db.database : config.db.sqlitePath}`);
process.exit(0); // the mysql pool would otherwise keep the process alive
