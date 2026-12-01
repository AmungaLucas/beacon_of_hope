// SQLite driver (local development and tests). node:sqlite is synchronous, so
// operations are serialized through a promise queue to keep behaviour identical
// to the MySQL driver under concurrent requests.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

let db = null;
let chain = Promise.resolve();

export async function init(cfg) {
  const file = path.resolve(cfg.sqlitePath || './data/beacon.sqlite');
  mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
}

const cleanParams = (params) => params.map((p) => (p === undefined ? null : p));

function dequeue(task) {
  const result = chain.then(task);
  chain = result.catch(() => undefined);
  return result;
}

function isSelect(sql) {
  return /^\s*(SELECT|WITH)\b/i.test(sql);
}

export async function query(sql, params = []) {
  return dequeue(() => {
    const stmt = db.prepare(sql);
    return stmt.all(...cleanParams(params));
  });
}

export async function run(sql, params = []) {
  return dequeue(() => {
    const stmt = db.prepare(sql);
    const info = stmt.run(...cleanParams(params));
    return { changes: info.changes ?? 0 };
  });
}

export async function tx(fn) {
  return dequeue(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const api = {
        query: (sql, params = []) => db.prepare(sql).all(...cleanParams(params)),
        exec: (sql, params = []) => {
          const info = db.prepare(sql).run(...cleanParams(params));
          return { changes: info.changes ?? 0 };
        },
      };
      const value = await fn(api);
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  });
}
