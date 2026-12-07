// Remote diagnostic: which exact query breaks /studio/categories?
// Prints only table/column existence and query errors — no secrets.
import { query, init as initDb } from '../src/db.js';

const has = async (kind, name) => {
  const rows = await query(kind === 'table'
    ? "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ?"
    : "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?",
    kind === 'table' ? [name] : name.split('.'));
  return rows[0].n > 0;
};

try {
  await initDb();
  console.log('categories table:', await has('table', 'categories'));
  console.log('whatsapp_groups table:', await has('table', 'whatsapp_groups'));
  console.log('whatsapp_groups.category column:', await has('column', 'whatsapp_groups.category'));
  console.log('whatsapp_groups.schedule_json column:', await has('column', 'whatsapp_groups.schedule_json'));
  const cats = await query('SELECT id, name FROM categories ORDER BY name LIMIT 5');
  console.log('categories rows:', cats.length, cats.map((c) => c.name).join(', '));
  try {
    const rows = await query(`
      SELECT c.name,
        (SELECT COUNT(*) FROM devotionals d WHERE LOWER(TRIM(d.category)) = LOWER(c.name)) AS devotionalsCount,
        (SELECT COUNT(*) FROM whatsapp_groups g WHERE LOWER(TRIM(g.category)) = LOWER(c.name)) AS groupsCount
      FROM categories c ORDER BY c.name LIMIT 3`);
    console.log('studio categories query: OK', JSON.stringify(rows));
  } catch (e) {
    console.log('studio categories query FAILED:', String(e.message).slice(0, 200));
  }
  console.log('devotionals count:', (await query('SELECT COUNT(*) AS n FROM devotionals'))[0].n);
} catch (e) {
  console.log('FATAL:', String(e.message).slice(0, 200));
}
process.exit(0);
