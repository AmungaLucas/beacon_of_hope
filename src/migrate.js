// Idempotent schema migration, shared by scripts/migrate.js and tests.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbDialect } from './db.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function schemaStatements() {
  const schemaFile =
    dbDialect === 'sqlite'
      ? path.join(here, 'schema-sqlite.sql')
      : path.join(here, 'schema-mysql.sql');
  const sql = readFileSync(schemaFile, 'utf8');
  return sql
    .split(';')
    .map((statement) => statement.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);
}

export async function runMigrations(query, exec) {
  for (const statement of schemaStatements()) {
    await exec(statement);
  }
  const queueColumns = await query(dbDialect === 'mysql'
    ? "SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'whatsapp_queue'"
    : 'PRAGMA table_info(whatsapp_queue)');
  const existing = new Set(queueColumns.map(({ name }) => name));
  for (const [name, type] of Object.entries({
    delivery_at: 'VARCHAR(40)', content_id: 'VARCHAR(64)', content_title: 'VARCHAR(255)',
    priority: 'INT NOT NULL DEFAULT 0',
  })) {
    if (!existing.has(name)) await exec(`ALTER TABLE whatsapp_queue ADD COLUMN ${name} ${type}`);
  }
  // Recurring group schedules (the studio's schedule editor). Existing rows
  // keep working: a bare send_time is read as a daily schedule until the
  // dashboard saves a richer one.
  const groupColumns = await query(dbDialect === 'mysql'
    ? "SELECT COLUMN_NAME AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'whatsapp_groups'"
    : 'PRAGMA table_info(whatsapp_groups)');
  if (!new Set(groupColumns.map(({ name }) => name)).has('schedule_json')) {
    await exec(`ALTER TABLE whatsapp_groups ADD COLUMN schedule_json ${dbDialect === 'mysql' ? 'TEXT NULL' : 'TEXT NULL'}`);
  }
  // Seed the unified category store from every category already in use — on
  // devotionals AND whatsapp groups — so both selectors show the same list
  // from the first boot after this migration. Case variants ("Faith"/"faith")
  // land as separate rows; the Categories page merges them by renaming.
  const seed = dbDialect === 'mysql'
    ? `INSERT IGNORE INTO categories (id, name, description, created_at, updated_at)
       SELECT UUID(), t.name, NULL, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3)
       FROM (
         SELECT DISTINCT TRIM(category) AS name FROM devotionals WHERE category <> ''
         UNION
         SELECT DISTINCT TRIM(category) FROM whatsapp_groups WHERE category <> ''
       ) t
       WHERE t.name <> ''
         AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.name = t.name)`
    : `INSERT INTO categories (id, name, description, created_at, updated_at)
       SELECT lower(hex(randomblob(16))), t.name, NULL, ?, ?
       FROM (
         SELECT DISTINCT TRIM(category) AS name FROM devotionals WHERE category <> ''
         UNION
         SELECT DISTINCT TRIM(category) FROM whatsapp_groups WHERE category <> ''
       ) t
       WHERE t.name <> ''
         AND NOT EXISTS (SELECT 1 FROM categories c WHERE c.name = t.name)`;
  const stamp = new Date().toISOString();
  await exec(seed, dbDialect === 'mysql' ? [] : [stamp, stamp]);
}

export async function listTables(query) {
  return dbDialect === 'mysql'
    ? query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name")
    : query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
}
