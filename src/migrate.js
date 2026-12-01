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
}

export async function listTables(query) {
  return dbDialect === 'mysql'
    ? query("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() ORDER BY table_name")
    : query("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
}
