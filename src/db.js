// Database access layer. Two interchangeable drivers:
//   mysql  — production (mysql2 pool, real transactions)
//   sqlite — local development and tests (node:sqlite, serialized queue)
// All DML is portable: '?' placeholders, TEXT/INT columns, UUID primary keys.
import { config, dialect } from './config.js';

let impl;

if (dialect === 'sqlite') {
  impl = await import('./db-sqlite.js');
} else {
  impl = await import('./db-mysql.js');
}

/** Run a SELECT; resolves to an array of row objects. */
export const query = (sql, params = []) => impl.query(sql, params);

/** Run INSERT/UPDATE/DELETE; resolves to { changes }. */
export const exec = async (sql, params = []) => {
  const result = await impl.run(sql, params);
  return { changes: result.changes ?? result.affectedRows ?? 0 };
};

/** Run fn({ query, exec }) inside a transaction; rolls back on throw. */
export const tx = (fn) => impl.tx(fn);

export const dbDialect = dialect;

export async function init() {
  await impl.init(config.db);
}

export async function ping() {
  await impl.query('SELECT 1 AS ok');
  return true;
}
