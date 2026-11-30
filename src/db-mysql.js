// MySQL driver (production). Uses a mysql2/promise pool.
import mysql from 'mysql2/promise';

let pool = null;
let dbConfig = null;

export async function init(cfg) {
  if (!cfg.user || !cfg.database) {
    throw new Error('MySQL is selected but DB_USER/DB_NAME are not configured. Check the server .env.');
  }
  dbConfig = cfg;
  pool = mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    waitForConnections: true,
    connectionLimit: 8,
    queueLimit: 0,
    namedPlaceholders: false,
    timezone: 'Z',
    charset: 'utf8mb4_unicode_ci',
  });
  await pool.query('SELECT 1');
}

const cleanParams = (params) => params.map((p) => (p === undefined ? null : p));

export async function query(sql, params = []) {
  const [rows] = await pool.query(sql, cleanParams(params));
  return Array.isArray(rows) ? rows : [];
}

export async function run(sql, params = []) {
  const [result] = await pool.query(sql, cleanParams(params));
  return { affectedRows: result.affectedRows ?? 0 };
}

export async function tx(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const api = {
      query: async (sql, params = []) => {
        const [rows] = await conn.query(sql, cleanParams(params));
        return Array.isArray(rows) ? rows : [];
      },
      exec: async (sql, params = []) => {
        const [result] = await conn.query(sql, cleanParams(params));
        return { changes: result.affectedRows ?? 0 };
      },
    };
    const value = await fn(api);
    await conn.commit();
    return value;
  } catch (error) {
    try {
      await conn.rollback();
    } catch {
      /* connection already broken */
    }
    throw error;
  } finally {
    conn.release();
  }
}
