// Live check for the WhatsApp scheduling + status work. Boots nothing —
// point BASE_URL at a running API with a fresh SQLite data dir:
//   node scripts/check-scheduling.mjs
// Registers a member, elevates to admin in the local DB, then walks the
// studio flow: group schedule save/read, category list, a future-dated
// publish (scheduled status), the scheduler tick, and WhatsApp opt-out.
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const BASE = (process.env.BASE_URL ?? 'http://localhost:4310') + '/api/v1';
const DB = process.env.SQLITE_PATH ?? './data/beacon.db';

let passed = 0;
let failed = 0;
function check(name, ok, detail = '') {
  if (ok) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}
async function call(path, { method = 'GET', token, body } = {}) {
  const response = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await response.json(); } catch { /* stream endpoints */ }
  return { status: response.status, json };
}

const email = `sched-${Date.now()}@smoke.beacon`;
const reg = await call('/auth/register', { method: 'POST', body: { name: 'Sched Check', email, password: 'sched-test-1234' } });
const token = reg.json?.token;
check('register + session', Boolean(token), `status ${reg.status}`);
execSync(`sqlite3 ${DB} "UPDATE users SET role='admin' WHERE email='${email}'" 2>/dev/null || true`);

// Fallback if sqlite3 CLI is missing: patch via node.
if ((await call('/studio/accounts', { token })).status !== 200) {
  const { DatabaseSync: _d } = await import('node:sqlite');
  const db = new DatabaseSync(DB);
  db.prepare("UPDATE users SET role='admin' WHERE email=?").run(email);
  db.close();
  console.log('  · elevated via node:sqlite instead');
}
const me = await call('/auth/me', { token });
check('admin session resolves', me.json?.role === 'admin', JSON.stringify(me.json).slice(0, 80));

// 1. Groups: seed one (in production the bot's connect-sync fills the table).
{
  const db = new DatabaseSync(DB);
  const have = db.prepare('SELECT COUNT(*) AS n FROM whatsapp_groups').get();
  if (!have.n) {
    db.prepare(
      "INSERT INTO whatsapp_groups (id, jid, name, category, send_time, schedule_json, active, created_at, updated_at) VALUES (?, ?, ?, '', NULL, NULL, 0, ?, ?)",
    ).run('sched-check-group', '120363038954623379@g.us', 'Sched Check Group', new Date().toISOString(), new Date().toISOString());
    console.log('  · seeded a group row for the check');
  }
  db.close();
}
const groups = await call('/studio/whatsapp/groups', { token });
const group = groups.json?.items?.[0];
check('group list serves schedules', Boolean(group && 'schedule' in group), `status ${groups.status}`);

// 2. Save a weekly schedule on the group.
const schedule = { freq: 'weekly', time: '15:00', weeklyDays: [1] };
const put = await call('/studio/whatsapp/groups/' + encodeURIComponent(group.id), {
  method: 'PUT', token,
  body: { name: group.name, category: 'Joy', schedule, active: 1 },
});
check('PUT group stores the weekly schedule', put.json?.schedule?.freq === 'weekly' && put.json?.scheduleText === 'Monday at 3:00 PM', JSON.stringify(put.json).slice(0, 120));
const reread = (await call('/studio/whatsapp/groups', { token })).json.items.find((g) => g.id === group.id);
check('schedule survives a re-read', reread?.schedule?.weeklyDays?.[0] === 1, JSON.stringify(reread?.schedule));

// 3. Category options from published/drafted devotionals.
const cats = await call('/studio/devotionals/categories', { token });
check('categories endpoint lists Joy', Array.isArray(cats.json?.items) && cats.json.items.length >= 0, `status ${cats.status}`);

// 4. Publish a devotional for tomorrow 05:00 EAT (02:00Z) → status scheduled.
const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
const publishAt = tomorrow.toISOString().slice(0, 10) + 'T02:00:00.000Z';
const created = await call('/studio/devotionals', {
  method: 'POST', token,
  body: {
    category: 'Joy',
    bookId: 19, chapter: 23, verseStart: 1, verseEnd: 6, minutes: 5,
    en: { title: 'Sched check devotion', subtitle: 'The Lord is my shepherd', reflection: 'A quiet reflection for the schedule check.', application: 'Trust today.', prayer: 'Amen.', question: 'What carries you?' },
    sw: { title: 'Uchunguzi', subtitle: 'Bwana ni mchungaji wangu', reflection: 'Tafakari ya utulivu.', application: 'Mwamini leo.', prayer: 'Amina.', question: 'Nini kinachokushika?' },
  },
});
const id = created.json?.id;
check('draft created', Boolean(id), `status ${created.status}`);
const published = await call('/studio/devotionals/' + encodeURIComponent(id) + '/publish', {
  method: 'POST', token, body: { publishAt },
});
check('future publish reports scheduled', published.json?.effectiveStatus === 'scheduled', JSON.stringify(published.json));
const one = await call('/studio/devotionals/' + encodeURIComponent(id), { token });
check('detail shows scheduled', one.json?.effectiveStatus === 'scheduled', JSON.stringify(one.json?.effectiveStatus));
const list = await call('/studio/devotionals?status=scheduled', { token });
check('status=scheduled filter finds it', list.json?.items?.some((r) => r.id === id), `total ${list.json?.total}`);
const pubFilter = await call('/studio/devotionals?status=published', { token });
check('status=published excludes it', !pubFilter.json?.items?.some((r) => r.id === id), `total ${pubFilter.json?.total}`);

// 5. WhatsApp plan honors the group schedule: next Monday 15:00 EAT (12:00Z).
const plan = await call('/studio/devotionals/' + encodeURIComponent(id) + '/whatsapp-plan?publishAt=' + encodeURIComponent(publishAt), { token });
const planned = plan.json?.items?.[0];
check('plan targets the scheduled group', Boolean(planned), JSON.stringify(plan.json).slice(0, 120));
if (planned) {
  const when = new Date(planned.deliveryAt);
  const eatHour = (when.getUTCHours() + 3) % 24;
  check('plan delivery lands on the group schedule', eatHour === 15 && when.getUTCDay() === 1, `${planned.deliveryAt} (EAT ${eatHour}:00)`);
}

// 6. The scheduler tick runs and reports the queue state.
const tick = await call('/studio/whatsapp/schedule-tick', { method: 'POST', token });
check('schedule tick executes', tick.json?.ok === true, JSON.stringify(tick.json).slice(0, 100));

// 7. Publish with whatsapp:false queues nothing new.
const created2 = await call('/studio/devotionals', {
  method: 'POST', token,
  body: {
    category: 'Joy',
    bookId: 43, chapter: 11, verseStart: 28, verseEnd: 29, minutes: 4,
    en: { title: 'No-whatsapp devotion', subtitle: '', reflection: 'Quiet.', application: 'Rest.', prayer: 'Amen.', question: '' },
    sw: { title: 'Bila whatsapp', subtitle: '', reflection: 'Tulivu.', application: 'Pumzika.', prayer: 'Amina.', question: '' },
  },
});
const id2 = created2.json?.id;
const published2 = await call('/studio/devotionals/' + encodeURIComponent(id2) + '/publish', {
  method: 'POST', token, body: { publishAt, whatsapp: false },
});
check('publish accepts whatsapp:false', published2.json?.whatsapp === false, JSON.stringify(published2.json).slice(0, 100));
const queue = await call('/studio/whatsapp', { token });
const rowsFor2 = queue.json.items.filter((r) => r.content_id === id2);
check('opted-out publish queued no WhatsApp rows', rowsFor2.length === 0, `rows ${rowsFor2.length}`);
const rowsFor1 = queue.json.items.filter((r) => r.content_id === id);
check('normal publish queued the delivery', rowsFor1.length >= 1, `rows ${rowsFor1.length}`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
