// Contract tests: the API is exercised exactly the way the mobile app and the
// studio call it, against a local SQLite database and a mock DeepSeek upstream.
// Run: npm test  (from the backend directory)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const PORT = 4311;
const MOCK_PORT = 4319;
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const APP_URL = `http://127.0.0.1:${PORT}`;

let serverProcess = null;
let mockServer = null;
let mockFailures = 0; // when > 0, the mock DeepSeek answers with errors and consumes one failure credit

async function api(pathname, { method = 'GET', body, token, expect = 200 } = {}) {
  const response = await fetch(BASE + pathname, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
  });
  const text = await response.text();
  let json = null;
  if (text && !/^\s*</.test(text)) json = JSON.parse(text);
  assert.equal(response.status, expect, `${method} ${pathname} -> ${response.status}: ${text.slice(0, 300)}`);
  return { status: response.status, headers: response.headers, json };
}

before(async () => {
  // Fresh database files for this run.
  for (const suffix of ['', '-wal', '-shm'])
    rmSync(path.join(root, `data/test-contract.sqlite${suffix}`), { force: true });

  mockServer = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (mockFailures > 0) {
        mockFailures -= 1;
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'mock upstream failure' }));
        return;
      }
      // Mock api.bible upstream: /v1/bibles/<id>/passages/<USFM.CH.V[-V2]>?content-type=json
      const bibleMatch = /^\/v1\/bibles\/([^/]+)\/passages\/([A-Z0-9]{3})\.(\d+)\.(\d+)(?:-([A-Z0-9]{3})\.(\d+)\.(\d+))?/.exec(req.url ?? '');
      if (bibleMatch) {
        const [, bibleId, usfm, chapter, verse, , , verseEndRaw] = bibleMatch;
        const verseEnd = Number(verseEndRaw ?? verse);
        const verseStart = Number(verse);
        if (Number(chapter) === 5) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ statusCode: 404, error: 'Not Found' }));
          return;
        }
        const verses = [];
        for (let v = verseStart; v <= verseEnd; v += 1) {
          verses.push({
            verse: v,
            text: `Mocked scripture text for ${usfm} ${chapter}:${v} (${bibleId}).`,
          });
        }
        const content = verses.map((item) => ({
          name: 'para',
          type: 'tag',
          attrs: { style: 'p' },
          items: [
            { name: 'verse', type: 'tag', attrs: { number: String(item.verse) }, items: [{ text: String(item.verse), type: 'text' }] },
            { text: item.text, type: 'text', attrs: { verseId: `${usfm}.${chapter}.${item.verse}` } },
          ],
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { id: `${bibleId}`, content } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: ' Reflect on this quietly. ' } }],
        }),
      );
    });
  });
  await new Promise((resolve) => mockServer.listen(MOCK_PORT, '127.0.0.1', resolve));

  serverProcess = spawn('node', [path.join(root, 'test/run-server.mjs')], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(PORT),
      DB_DIALECT: 'sqlite',
      SQLITE_PATH: './data/test-contract.sqlite',
      APP_URL,
      CORS_ORIGINS: '*',
      DEEPSEEK_API_KEY: 'test-key',
      DEEPSEEK_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
      DEEPSEEK_MODEL: 'deepseek-chat',
      AI_DAILY_LIMIT: '10',
      AUTH_REGISTER_LIMIT: '50',
      MPESA_CONSUMER_KEY: 'test',
      MPESA_CONSUMER_SECRET: 'test',
      MPESA_SHORTCODE: '174379',
      MPESA_PASSKEY: 'test',
      PAYSTACK_SECRET_KEY: 'sk_test_invalid',
      PAYSTACK_WEBHOOK_SECRET: 'whsec_test',
      GIVING_MINIMUM: '10',
      GIVING_MAXIMUM: '50000',
      API_BIBLE_KEY: 'test-key',
      API_BIBLE_BASE_URL: `http://127.0.0.1:${MOCK_PORT}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverProcess.stdout.on('data', () => {});
  serverProcess.stderr.on('data', (chunk) => process.stderr.write(`[server] ${chunk}`));

  // Wait for readiness.
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/health`);
      if (response.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('test server did not become ready');
});

after(async () => {
  serverProcess?.kill('SIGTERM');
  mockServer?.close();
});

// --- Health and misc ---
test('health identifies the clean mobile backend', async () => {
  const { json } = await api('/health');
  assert.equal(json.service, 'beacon-of-hope-api');
  assert.equal(json.apiVersion, 1);
  assert.equal(json.client, 'mobile');
  assert.ok(json.build);
});

test('health/database reports a connected database', async () => {
  const { json } = await api('/health/database');
  assert.equal(json.status, 'connected');
});

test('health/ready reports an applied schema', async () => {
  const { json } = await api('/health/ready');
  assert.equal(json.status, 'ready');
});

test('unknown endpoints return JSON, never a web page', async () => {
  const { json } = await api('/does-not-exist', { expect: 404 });
  assert.equal(json.code, 'NOT_FOUND');
  assert.ok(json.error);
});

// --- Authentication ---
test('registration creates a reader and returns a usable token', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Reader One', email: 'reader1@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  assert.equal(json.user.role, 'user');
  assert.ok(json.token);
  const me = await api('/auth/me', { token: json.token });
  assert.equal(me.json.email, 'reader1@example.test');
  assert.equal(me.json.role, 'user');
});

test('duplicate registration is rejected with a readable error', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Reader Two', email: 'reader1@example.test', password: 'Test-only-password42' },
    expect: 409,
  });
  assert.equal(json.code, 'EMAIL_TAKEN');
});

// --- Bible passage proxy (offline bibles ship in the app; these stream online) ---
test('bible passage streams a translation with per-verse rows and caches it', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Bible Reader', email: 'bible-reader@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const token = json.token;
  const first = await api('/bible/passage?bookId=43&chapter=3&verseStart=16&verseEnd=17&translation=appniv', { token });
  assert.equal(first.json.translation, 'appniv');
  assert.equal(first.json.reference, 'John 3:16-17');
  assert.deepEqual(first.json.verses.map((verse) => verse.verse), [16, 17]);
  assert.match(first.json.text, /Mocked scripture text/);
  assert.equal(first.json.cached, false);
  const second = await api('/bible/passage?bookId=43&chapter=3&verseStart=16&verseEnd=17&translation=appniv', { token });
  assert.equal(second.json.cached, true);
  assert.equal(second.json.verses[0].text, first.json.verses[0].text);
});

test('bible passage defaults to appniv', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Bible Reader Two', email: 'bible-reader2@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const def = await api('/bible/passage?bookId=19&chapter=23&verseStart=1&verseEnd=1', { token: json.token });
  assert.equal(def.json.translation, 'appniv');
  assert.equal(def.json.reference, 'Psalms 23:1');
});

test('bible passage rejects unknown translations and unprovisioned ones', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Bible Reader Three', email: 'bible-reader3@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const token = json.token;
  const unknown = await api('/bible/passage?bookId=43&chapter=3&verseStart=16&translation=msg', { token, expect: 400 });
  assert.equal(unknown.json.code, 'TRANSLATION_UNKNOWN');
  // Amplified rejects ranged ids upstream: the server fetches verse by verse.
  const amp = await api('/bible/passage?bookId=43&chapter=3&verseStart=16&verseEnd=17&translation=amp', { token });
  assert.equal(amp.json.translation, 'amp');
  assert.equal(amp.json.verses.length, 2);
  const nlt = await api('/bible/passage?bookId=43&chapter=3&verseStart=16&verseEnd=17&translation=nlt', { token });
  assert.equal(nlt.json.translation, 'nlt');
  assert.equal(nlt.json.verses.length, 2);
});

test('bible passage maps a missing passage to a readable 404', async () => {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Bible Reader Four', email: 'bible-reader4@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const missing = await api('/bible/passage?bookId=19&chapter=5&verseStart=1&translation=appniv', { token: json.token, expect: 404 });
  assert.equal(missing.json.code, 'PASSAGE_NOT_FOUND');
});

test('wrong password reports invalid credentials', async () => {
  await api('/auth/login', {
    method: 'POST',
    body: { email: 'reader1@example.test', password: 'not-the-password' },
    expect: 401,
  });
});

test('logout invalidates the session', async () => {
  const register = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Reader Three', email: 'reader3@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  await api('/auth/logout', { method: 'POST', token: register.json.token, expect: 204 });
  await api('/auth/me', { token: register.json.token, expect: 401 });
});

test('weak passwords are rejected', async () => {
  await api('/auth/register', {
    method: 'POST',
    body: { name: 'Shorty', email: 'shorty@example.test', password: 'short' },
    expect: 400,
  });
});

// --- Public content: empty at first, then lifecycle through the studio ---
async function loginAs(email, password) {
  const { json } = await api('/auth/login', { method: 'POST', body: { email, password } });
  return json.token;
}

let adminToken = null;
let editorToken = null;
let readerToken = null;

test('seeded staff accounts can sign in', async () => {
  // Seed directly through the register endpoint then elevate in the database.
  const admin = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Ada Admin', email: 'admin@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const editor = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Eli Editor', email: 'editor@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const reader = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Rita Reader', email: 'reader-rita@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(root, 'data/test-contract.sqlite'));
  db.prepare("UPDATE users SET role='admin' WHERE email='admin@example.test'").run();
  db.prepare("UPDATE users SET role='editor' WHERE email='editor@example.test'").run();
  db.close();
  adminToken = await loginAs('admin@example.test', 'Test-only-password42');
  editorToken = await loginAs('editor@example.test', 'Test-only-password42');
  readerToken = reader.json.token;
  const me = await api('/auth/me', { token: adminToken });
  assert.equal(me.json.role, 'admin');
});

// --- Verse thoughts: public per-verse conversation, offline-sync friendly ---
test('verse thoughts: members publish, guests read, badges count contributors', async () => {
  const post1 = await api('/bible/thoughts', {
    method: 'POST',
    token: readerToken,
    body: { bookId: 1, chapter: 1, verse: 1, body: 'Light began here. Grateful for beginnings.' },
    expect: 201,
  });
  assert.ok(post1.json.id);
  await api('/bible/thoughts', {
    method: 'POST',
    token: readerToken,
    body: { bookId: 1, chapter: 1, verse: 1, body: 'Second thought on the same verse.' },
    expect: 201,
  });
  await api('/bible/thoughts', {
    method: 'POST',
    token: adminToken,
    body: { bookId: 1, chapter: 1, verse: 2, body: 'The Spirit hovering over chaos speaks to me.' },
    expect: 201,
  });
  const dup = await api('/bible/thoughts', {
    method: 'POST',
    token: adminToken,
    body: { bookId: 1, chapter: 1, verse: 2, body: 'Offline draft sync', clientUuid: 'draft-abc123456' },
    expect: 201,
  });
  const dup2 = await api('/bible/thoughts', {
    method: 'POST',
    token: adminToken,
    body: { bookId: 1, chapter: 1, verse: 2, body: 'Offline draft sync', clientUuid: 'draft-abc123456' },
    expect: 200,
  });
  assert.equal(dup.json.id, dup2.json.id);
  assert.equal(dup2.json.duplicate, true);
  const thread = await api('/bible/thoughts/verse?bookId=1&chapter=1&verse=1');
  assert.equal(thread.json.total, 2);
  assert.equal(thread.json.contributors, 1);
  assert.equal(thread.json.items.every((item) => !/@/.test(JSON.stringify(item))), true);
  assert.equal(thread.json.items[0].mine, false);
  const chapter = await api('/bible/thoughts/chapter?bookId=1&chapter=1');
  assert.equal(chapter.json.thoughts, 4);
  assert.equal(chapter.json.contributors, 2);
  const summary = await api('/bible/thoughts/summary');
  const genesis = summary.json.books.find((book) => book.bookId === 1);
  assert.equal(genesis.contributors, 2);
  const edited = await api(`/bible/thoughts/${post1.json.id}`, {
    method: 'PATCH',
    token: readerToken,
    body: { body: 'Edited reflection on Genesis 1:1.' },
  });
  assert.equal(edited.json.edited, true);
  await api('/bible/thoughts', {
    method: 'POST',
    body: { bookId: 1, chapter: 1, verse: 1, body: 'Guests cannot publish.' },
    expect: 401,
  });
});

test('verse thoughts: expired edits are rejected while deletion remains available', async () => {
  const posted = await api('/bible/thoughts', {
    method: 'POST',
    token: readerToken,
    body: { bookId: 1, chapter: 1, verse: 5, body: 'A thought with an edit deadline.' },
    expect: 201,
  });
  const id = posted.json.id;
  const db = new DatabaseSync(path.join(root, 'data/test-contract.sqlite'));
  try {
    db.prepare('UPDATE verse_thoughts SET created_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 10 * 60 * 1000).toISOString(), id);
  } finally {
    db.close();
  }
  const rejected = await api(`/bible/thoughts/${id}`, {
    method: 'PATCH',
    token: readerToken,
    body: { body: 'An edit after the deadline.' },
    expect: 403,
  });
  assert.equal(rejected.json.code, 'EDIT_WINDOW_CLOSED');
  await api(`/bible/thoughts/${id}`, { method: 'DELETE', token: readerToken });
});

test('verse thoughts: reports auto-hide at three and moderation restores', async () => {
  const created = await api('/bible/thoughts', {
    method: 'POST',
    token: readerToken,
    body: { bookId: 1, chapter: 1, verse: 3, body: 'Thought to be reported by the community.' },
    expect: 201,
  });
  const third = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Reporter Three', email: 'reporter3@example.test', password: 'Test-only-password42' },
    expect: 201,
  });
  await api(`/bible/thoughts/${created.json.id}/report`, { method: 'POST', token: editorToken, body: { reason: 'spam' } });
  const second = await api(`/bible/thoughts/${created.json.id}/report`, { method: 'POST', token: adminToken, body: {} });
  assert.equal(second.json.reportCount, 2);
  const thirdReport = await api(`/bible/thoughts/${created.json.id}/report`, { method: 'POST', token: third.json.token, body: {} });
  assert.equal(thirdReport.json.hidden, true);
  const thread = await api('/bible/thoughts/verse?bookId=1&chapter=1&verse=3');
  assert.equal(thread.json.total, 0);
  const queue = await api('/studio/thoughts/moderation?filter=hidden', { token: adminToken });
  assert.ok(queue.json.items.some((item) => item.id === created.json.id));
  await api(`/studio/thoughts/${created.json.id}/restore`, { method: 'POST', token: adminToken });
  const after = await api('/bible/thoughts/verse?bookId=1&chapter=1&verse=3');
  assert.equal(after.json.total, 1);
  await api('/studio/thoughts/stats', { token: editorToken });
  const forbidden = await api(`/studio/thoughts/${created.json.id}/hide`, { method: 'POST', token: editorToken, expect: 403 });
  assert.equal(forbidden.json.code, 'FORBIDDEN');
});

test('verse thoughts: offline drafts sync idempotently', async () => {
  const sync = await api('/bible/thoughts/sync', {
    method: 'POST',
    token: readerToken,
    body: {
      items: [
        { clientUuid: 'offline-draft-1', bookId: 1, chapter: 1, verse: 4, body: 'Written offline during the commute.' },
        { clientUuid: 'offline-draft-1', bookId: 1, chapter: 1, verse: 4, body: 'Written offline during the commute.' },
        { clientUuid: 'bad uuid with spaces!', bookId: 1, chapter: 1, verse: 5, body: 'Should be invalid.' },
      ],
    },
  });
  assert.deepEqual(
    sync.json.results.map((result) => result.status),
    ['created', 'duplicate', 'invalid'],
  );
  const thread = await api('/bible/thoughts/verse?bookId=1&chapter=1&verse=4');
  assert.equal(thread.json.total, 1);
});

test('verse thoughts v2: likes toggle and replies thread Facebook-style', async () => {
  const thought = await api('/bible/thoughts', {
    method: 'POST',
    token: readerToken,
    body: { bookId: 19, chapter: 23, verse: 1, body: 'The Shepherd knows my name.' },
    expect: 201,
  });
  // likes: toggle on, off, on
  let like = await api(`/bible/thoughts/${thought.json.id}/like`, { method: 'POST', token: adminToken });
  assert.equal(like.json.liked, true);
  assert.equal(like.json.likes, 1);
  like = await api(`/bible/thoughts/${thought.json.id}/like`, { method: 'POST', token: adminToken });
  assert.equal(like.json.liked, false);
  like = await api(`/bible/thoughts/${thought.json.id}/like`, { method: 'POST', token: adminToken });
  assert.equal(like.json.likes, 1);
  // replies: editor replies, then a reply to the reply flattens to the same parent
  const reply = await api('/bible/thoughts', {
    method: 'POST',
    token: editorToken,
    body: { bookId: 19, chapter: 23, verse: 1, body: 'Amen — He has never once let go.', parentThoughtId: thought.json.id },
    expect: 201,
  });
  const replyToReply = await api('/bible/thoughts', {
    method: 'POST',
    token: adminToken,
    body: { bookId: 19, chapter: 23, verse: 1, body: 'Same here. Psalm 23 carried me through July.', parentThoughtId: reply.json.id },
    expect: 201,
  });
  // guests read the thread with likes and replies inline
  const thread = await api('/bible/thoughts/verse?bookId=19&chapter=23&verse=1');
  assert.equal(thread.json.total, 3);
  const topLevel = thread.json.items[0];
  assert.equal(topLevel.id, thought.json.id);
  assert.equal(topLevel.replyCount, 2);
  assert.equal(topLevel.likes, 1);
  assert.equal(topLevel.liked, false);
  assert.equal(topLevel.replies.length, 2);
  assert.ok(topLevel.replies.every((item) => item.parentId === undefined && item.replies === undefined));
  // deleting the parent removes its replies from the conversation
  await api(`/bible/thoughts/${thought.json.id}`, { method: 'DELETE', token: readerToken });
  const after = await api('/bible/thoughts/verse?bookId=19&chapter=23&verse=1');
  assert.equal(after.json.total, 0);
});

test('an empty database serves empty public content', async () => {
  const feed = await api('/devotionals');
  assert.deepEqual(feed.json, []);
  const archive = await api('/devotionals/archive?page=1&limit=20');
  assert.deepEqual(archive.json, { items: [], page: 1, limit: 20, total: 0, hasMore: false });
  const inspirations = await api('/inspirations');
  assert.deepEqual(inspirations.json, []);
  const config = await api('/config');
  assert.deepEqual(config.json.giving, { mpesa: true, card: true, minimum: 10, maximum: 50000 });
});

test('readers cannot reach studio endpoints', async () => {
  await api('/studio/devotionals', { token: readerToken, expect: 403 });
  await api('/studio/donations', { token: editorToken, expect: 403 });
  await api('/studio/accounts', { token: readerToken, expect: 403 });
});

let draftId = null;

test('an editor creates and submits a draft; publishing is admin-only', async () => {
  const created = await api('/studio/devotionals', {
    method: 'POST',
    token: editorToken,
    body: {
      category: 'trust',
      bookId: 19,
      chapter: 23,
      verseStart: 1,
      verseEnd: 6,
      minutes: 5,
      en: { title: 'The Lord is my shepherd', subtitle: 'Psalm 23', reflection: 'Care flows from the Shepherd.', application: 'Rest today.', prayer: 'Lord, lead me.', question: 'Where do you need leading?' },
      sw: { title: 'Bwana ni mchungaji wangu', subtitle: 'Zaburi 23', reflection: 'Huduma inatoka kwa Mchungaji.', application: 'Pumzika leo.', prayer: 'Bwana, niongoze.', question: 'Unahitaji kukuongozwa wapi?' },
    },
    expect: 201,
  });
  draftId = created.json.id;
  assert.equal(created.json.status, 'draft');
  assert.equal(created.json.en.title, 'The Lord is my shepherd');
  assert.equal(created.json.sw.title, 'Bwana ni mchungaji wangu');

  await api(`/studio/devotionals/${draftId}/publish`, {
    method: 'POST',
    token: editorToken,
    body: { publishAt: new Date().toISOString() },
    expect: 403,
  });
  await api(`/studio/devotionals/${draftId}/submit`, { method: 'POST', token: editorToken });

  const published = await api(`/studio/devotionals/${draftId}/publish`, {
    method: 'POST',
    token: adminToken,
    body: { publishAt: new Date().toISOString() },
  });
  assert.equal(published.json.status, 'published');
});

test('published due content is public; drafts and future schedules are not', async () => {
  const feed = await api('/devotionals');
  assert.equal(feed.json.length, 1);
  assert.equal(feed.json[0].id, draftId);
  assert.equal(feed.json[0].category, 'trust');
  assert.equal(feed.json[0].en.reflection, 'Care flows from the Shepherd.');
  const detail = await api(`/devotionals/${draftId}`);
  assert.equal(detail.json.id, draftId);

  // Future scheduled reading stays hidden.
  const future = await api('/studio/devotionals', {
    method: 'POST',
    token: adminToken,
    body: {
      category: 'hope',
      en: { title: 'Future hope', subtitle: '', reflection: 'x' },
      sw: { title: 'Matumaini yajayo', subtitle: '', reflection: 'x' },
    },
    expect: 201,
  });
  await api(`/studio/devotionals/${future.json.id}/publish`, {
    method: 'POST',
    token: adminToken,
    body: { publishAt: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString() },
  });
  const hidden = await api(`/devotionals/${future.json.id}`, { expect: 404 });
  assert.equal(hidden.json.code, 'NOT_FOUND');
  const feedAfter = await api('/devotionals');
  assert.equal(feedAfter.json.length, 1);
});

test('WhatsApp publication previews eligible groups, queues scheduled rows, and dispatches in place', async () => {
  const db = new DatabaseSync(path.join(root, 'data/test-contract.sqlite'));
  const groups = [
    ['wa-instant', '101@g.us', 'Instant', '', null, 1],
    ['wa-daily', '102@g.us', 'Morning', 'hope', '06:30', 1],
    ['wa-paused', '103@g.us', 'Paused', '', null, 0],
    ['wa-other', '104@g.us', 'Other category', 'peace', '05:00', 1],
  ];
  const now = new Date().toISOString();
  const insert = db.prepare('INSERT INTO whatsapp_groups (id, jid, name, category, send_time, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  try {
    for (const group of groups) insert.run(...group, now, now);
    const created = await api('/studio/devotionals', {
      method: 'POST', token: adminToken, expect: 201,
      body: { category: 'hope', en: { title: 'Scheduled hope' } },
    });
    const path = `/studio/devotionals/${created.json.id}`;
    const publishAt = '2099-01-02T21:15:00.000Z';
    const preview = await api(`${path}/whatsapp-plan?publishAt=${encodeURIComponent(publishAt)}`, { token: adminToken });
    assert.deepEqual(preview.json.items.map(({ target, deliveryAt }) => [target, deliveryAt]), [
      ['101@g.us', publishAt],
      ['102@g.us', '2099-01-03T03:30:00.000Z'],
    ]);
    const publish = { method: 'POST', token: adminToken, body: { publishAt, whatsappPlanToken: preview.json.token } };
    db.prepare("UPDATE whatsapp_groups SET active = 0 WHERE id = 'wa-daily'").run();
    const stale = await api(`${path}/publish`, { ...publish, expect: 409 });
    assert.equal(stale.json.code, 'WHATSAPP_PLAN_CHANGED');
    db.prepare("UPDATE whatsapp_groups SET active = 1 WHERE id = 'wa-daily'").run();
    await api(`${path}/publish`, publish);
    await api(`${path}/publish`, publish);
    const queue = await api('/studio/whatsapp', { token: adminToken });
    const deliveries = queue.json.items.filter((row) => row.content_id === created.json.id);
    assert.equal(deliveries.length, 2);
    const morning = deliveries.find((row) => row.target === '102@g.us');
    assert.equal(morning.content_title, 'Scheduled hope');
    assert.equal(morning.delivery_at, '2099-01-03T03:30:00.000Z');
    await api(`/studio/whatsapp/queue/${morning.id}/dispatch`, { method: 'POST', token: adminToken });
    const dispatched = db.prepare('SELECT * FROM whatsapp_queue WHERE id = ?').get(morning.id);
    assert.equal(dispatched.priority, 1);
    assert.equal(dispatched.created_at, morning.created_at);
    assert.ok(Date.parse(dispatched.delivery_at) <= Date.now());
    await api(`${path}/publish`, publish);
    assert.equal(db.prepare('SELECT priority FROM whatsapp_queue WHERE id = ?').get(morning.id).priority, 1);

    await api(`${path}/unpublish`, { method: 'POST', token: adminToken });
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM whatsapp_queue WHERE content_id = ?').get(created.json.id).count, 0);
  } finally {
    db.exec("DELETE FROM whatsapp_groups WHERE id LIKE 'wa-%'");
    db.close();
  }
});

test('archive search, ordering and pagination work', async () => {
  const second = await api('/studio/devotionals', {
    method: 'POST',
    token: adminToken,
    body: {
      category: 'peace',
      en: { title: 'Peace be still', subtitle: '', reflection: 'x' },
      sw: { title: 'Amani', subtitle: '', reflection: 'x' },
    },
    expect: 201,
  });
  await api(`/studio/devotionals/${second.json.id}/publish`, {
    method: 'POST',
    token: adminToken,
    body: { publishAt: new Date(Date.now() - 60_000).toISOString() },
  });
  const page1 = await api('/devotionals/archive?q=peace&order=newest&page=1&limit=1');
  assert.equal(page1.json.total, 1);
  assert.equal(page1.json.items[0].en.title, 'Peace be still');
  const newest = await api('/devotionals/archive?order=newest&limit=20');
  assert.equal(newest.json.items[0].en.title, 'The Lord is my shepherd');
  const oldest = await api('/devotionals/archive?order=oldest&limit=20');
  assert.equal(oldest.json.items[0].en.title, 'Peace be still');
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const range = await api(`/devotionals/archive?from=${day}&to=${day}`);
  assert.equal(range.json.total, 2);
});

// --- Inspirations ---
test('inspiration urls must be official TikTok video links', async () => {
  await api('/studio/inspirations', {
    method: 'POST',
    token: editorToken,
    body: { title: 'Nope', url: 'https://youtu.be/x' },
    expect: 400,
  });
  const created = await api('/studio/inspirations', {
    method: 'POST',
    token: editorToken,
    body: {
      title: 'Be encouraged',
      titleSw: 'Fariji',
      description: 'A word for today',
      url: 'https://www.tiktok.com/@beacon/video/7293001112223334445',
      category: 'encourage',
    },
    expect: 201,
  });
  assert.ok(created.json.id);
  await api(`/studio/inspirations/${created.json.id}/publish`, {
    method: 'POST',
    token: adminToken,
    body: { publishAt: new Date(Date.now() - 30_000).toISOString() },
  });
  const feed = await api('/inspirations');
  assert.equal(feed.json.length, 1);
  assert.equal(feed.json[0].title, 'Be encouraged');
  assert.equal(feed.json[0].titleSw, 'Fariji');
  assert.equal(feed.json[0].status, 'published');
});

// --- Notes (private sync) ---
test('note sync rejects stale revisions with 409 and scopes records per account', async () => {
  const noteId = `note-${randomUUID()}`;
  const created = await api(`/notes/${noteId}`, {
    method: 'PUT',
    token: readerToken,
    body: { revision: 0, note: { title: 'Sunday sermon', body: 'Grace.', kind: 'sermon', preacher: 'Pastor A', church: 'Chapel', sermonDate: '2026-11-29', html: '<p>Grace.</p>' } },
  });
  assert.equal(created.json.revision, 1);
  const stale = await api(`/notes/${noteId}`, { method: 'PUT', token: readerToken, body: { revision: 0, note: { title: 'Stale' } }, expect: 409 });
  assert.equal(stale.json.code, 'NOTE_CONFLICT');
  const updated = await api(`/notes/${noteId}`, { method: 'PUT', token: readerToken, body: { revision: 1, note: { title: 'Sunday sermon v2', body: 'Grace upon grace.', kind: 'sermon' } } });
  assert.equal(updated.json.revision, 2);
  const list = await api('/notes', { token: readerToken });
  assert.equal(list.json.length, 1);
  assert.equal(list.json[0].title, 'Sunday sermon v2');
  // Another account cannot see or overwrite the note.
  const other = await api(`/notes/${noteId}`, { method: 'PUT', token: editorToken, body: { revision: 2, note: { title: 'Hijack' } }, expect: 409 });
  assert.equal(other.json.code, 'NOTE_CONFLICT');
  await api(`/notes/${noteId}`, { token: editorToken, expect: 404 });
  await api(`/notes/${noteId}`, { method: 'DELETE', token: readerToken, expect: 204 });
});

// --- AI access ---
test('ai access reflects limits, trial uses and availability', async () => {
  const { json } = await api('/ai/access', { token: readerToken });
  assert.equal(json.freeTotal, 5);
  assert.equal(json.freeUsed, 0);
  assert.equal(json.freeRemaining, 5);
  assert.equal(json.staff, false);
  assert.equal(json.monthlyPrice, 150);
  assert.equal(json.currency, 'KES');
  assert.equal(json.dailyLimit, 10);
  assert.equal(json.billingAvailable, false);
  assert.equal(json.aiEnabled, true);
  const staff = await api('/ai/access', { token: adminToken });
  assert.equal(staff.json.staff, true);
  assert.equal(staff.json.active, true);
});

test('ai assist reserves a free use, restores it on upstream failure, and requires consent', async () => {
  await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'summarize', text: 'The Lord is my shepherd.', language: 'en', consent: false }, expect: 400 });
  const first = await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'summarize', text: 'The Lord is my shepherd.', language: 'en', consent: true } });
  assert.equal(first.json.text, 'Reflect on this quietly.');
  let access = await api('/ai/access', { token: readerToken });
  assert.equal(access.json.freeUsed, 1);

  mockFailures = 1; // next upstream call fails
  const failed = await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'questions', text: 'The Lord is my shepherd.', language: 'en', consent: true }, expect: 502 });
  assert.equal(failed.json.code, 'AI_UNAVAILABLE');
  access = await api('/ai/access', { token: readerToken });
  assert.equal(access.json.freeUsed, 1); // restored

  // Exhaust the remaining four trial uses, then require the plan.
  for (let i = 0; i < 4; i += 1) {
    await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'summarize', text: 'He leads me beside still waters.', language: 'en', consent: true } });
  }
  access = await api('/ai/access', { token: readerToken });
  assert.equal(access.json.freeRemaining, 0);
  const exhausted = await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'summarize', text: 'Surely goodness.', language: 'en', consent: true }, expect: 402 });
  assert.equal(exhausted.json.code, 'AI_PLAN_REQUIRED');
});

test('ai entitlements grant continued reader access and are audited', async () => {
  const accounts = await api('/studio/accounts', { token: adminToken });
  const rita = accounts.json.items.find((item) => item.email === 'reader-rita@example.test');
  assert.ok(rita);
  const future = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
  await api(`/studio/ai/entitlements/${rita.id}`, { method: 'PUT', token: adminToken, body: { paidUntil: future, note: 'complimentary' } });
  const access = await api('/ai/access', { token: readerToken });
  assert.equal(access.json.active, true);
  assert.equal(new Date(access.json.paidUntil).getTime(), new Date(future).getTime());
  const assisted = await api('/ai/assist', { method: 'POST', token: readerToken, body: { action: 'questions', text: 'Still waters.', language: 'en', consent: true } });
  assert.ok(assisted.json.text);
  const audit = await api('/studio/audit', { token: adminToken });
  assert.ok(audit.json.items.some((item) => item.action === 'ai.entitlement' && item.target === rita.id));
});

// --- Giving ---
test('donations reject bad amounts and stay pending when providers refuse', async () => {
  await api('/donations', { method: 'POST', body: { amount: 5, method: 'mpesa', phone: '0712345678', idempotencyKey: 'k1' }, expect: 400 });
  await api('/donations', { method: 'POST', body: { amount: 250, method: 'mpesa', phone: '0712345678', idempotencyKey: 'k2' } });
  // Providers with junk credentials refuse the upstream call: the record stays
  // pending and the same idempotency key returns the same attempt.
  const first = await api('/donations', {
    method: 'POST',
    body: { amount: 250, method: 'mpesa', phone: '0712 345 678', idempotencyKey: 'k3', clientToken: 'client-token-1' },
  });
  assert.equal(first.json.donation.status, 'pending');
  assert.equal(first.json.donation.amount, 250);
  assert.ok(first.json.token);
  const retry = await api('/donations', {
    method: 'POST',
    body: { amount: 250, method: 'mpesa', phone: '0712 345 678', idempotencyKey: 'k3', clientToken: 'client-token-1' },
  });
  assert.equal(retry.json.donation.id, first.json.donation.id);
  const refreshed = await api(`/donations/${first.json.donation.id}/refresh?token=${encodeURIComponent(first.json.token)}`, { method: 'POST', body: {} });
  assert.equal(refreshed.json.status, 'pending');
  const history = await api('/donations/history', { token: readerToken });
  assert.deepEqual(history.json, []);
});

test('card giving returns pending with a receipt token and guest recovery works', async () => {
  const gift = await api('/donations', {
    method: 'POST',
    body: { amount: 1000, method: 'card', email: 'guest@example.test', idempotencyKey: 'k4', clientToken: 'client-token-2' },
  });
  assert.equal(gift.json.donation.status, 'pending');
  assert.ok(gift.json.token);
  const refreshed = await api(`/donations/${gift.json.donation.id}/refresh?token=${encodeURIComponent(gift.json.token)}`, { method: 'POST', body: {} });
  assert.equal(refreshed.json.status, 'pending');
});

test('paystack webhook verifies signatures over the raw body', async () => {
  const raw = JSON.stringify({ event: 'charge.success', data: { reference: 'no-such-donation' } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha512', 'whsec_test').update(`${timestamp}.${raw}`).digest('hex');
  const good = await fetch(`${BASE}/payments/paystack/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Paystack-Signature': `t=${timestamp},v1=${signature}` },
    body: raw,
  });
  assert.equal(good.status, 200);
  const bad = await fetch(`${BASE}/payments/paystack/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Paystack-Signature': `t=${timestamp},v1=${'0'.repeat(128)}` },
    body: raw,
  });
  assert.equal(bad.status, 400);
});

test('finance reports are admin-only and totals split statuses', async () => {
  await api('/studio/donations', { token: editorToken, expect: 403 });
  const report = await api('/studio/donations', { token: adminToken });
  assert.equal(report.json.totals.pending.count, 3);
  assert.equal(report.json.totals.pending.amount, 1500);
  assert.equal(report.json.total, 3);
});

test('role changes are audited and self-role changes blocked', async () => {
  const accounts = await api('/studio/accounts', { token: adminToken });
  const rita = accounts.json.items.find((item) => item.email === 'reader-rita@example.test');
  await api(`/studio/accounts/${rita.id}/role`, { method: 'PUT', token: adminToken, body: { role: 'editor' } });
  const me = await api('/auth/me', { token: adminToken });
  const self = await fetch(BASE + `/studio/accounts/${me.json.id}/role`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
    body: JSON.stringify({ role: 'user' }),
  });
  assert.equal(self.status, 409);
  await api(`/studio/accounts/${rita.id}/role`, { method: 'PUT', token: adminToken, body: { role: 'user' } });
  const audit = await api('/studio/audit', { token: adminToken });
  assert.ok(audit.json.items.some((item) => item.action === 'account.role'));
});

/* ====== journey v1: mood, completion, streaks, backfill, journal, studio ====== */

const J = {
  d1: '2026-12-01',
  d2: '2026-12-02',
  d3: '2026-12-03',
  d4: '2026-12-04',
};

async function journeyUser(email) {
  const { json } = await api('/auth/register', {
    method: 'POST',
    body: { name: 'Journey Tester', email, password: 'Test-only-password42' },
    expect: 201,
  });
  return json.token;
}

test('mood check-ins upsert per local day, validate the list, and keep notes private', async () => {
  const token = await journeyUser('journey-mood@example.test');
  const first = await api('/mood', { method: 'POST', token, body: { localDate: J.d1, mood: 'grateful', note: 'quiet morning', tzOffset: '+03:00' } });
  assert.equal(first.json.created, true);
  assert.equal(first.json.entry.mood, 'grateful');
  const update = await api('/mood', { method: 'POST', token, body: { localDate: J.d1, mood: 'peaceful', note: 'quiet morning' } });
  assert.equal(update.json.created, false);
  assert.equal(update.json.entry.mood, 'peaceful');
  await api('/mood', { method: 'POST', token, body: { localDate: J.d1, mood: 'furious' }, expect: 400 });
  const read = await api(`/mood?date=${J.d1}`, { token });
  assert.equal(read.json.entry.note, 'quiet morning');
  assert.ok(!('user_id' in read.json.entry), 'entries never echo internal ids');
  const empty = await api(`/mood?date=${J.d3}`, { token });
  assert.equal(empty.json.entry, null);
  const history = await api('/mood/history?days=30&asOf=2026-12-06', { token });
  assert.ok(history.json.items.some((item) => item.date === J.d1));
});

test('journey completion is idempotent and the streak engine runs its states', async () => {
  const token = await journeyUser('journey-streak@example.test');
  const first = await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d1, today: J.d1 }, expect: 201 });
  assert.equal(first.status, 201);
  assert.equal(first.json.streak.state, 'continued');
  assert.equal(first.json.streak.currentStreak, 1);
  const repeat = await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d1, today: J.d1 } });
  assert.equal(repeat.json.status, 'already_completed');
  assert.equal(repeat.json.streak.currentStreak, 1, 'replays never double-count');
  await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d2, today: J.d2 }, expect: 201 });
  const gapped = await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d4, today: J.d4 }, expect: 201 });
  assert.equal(gapped.json.streak.state, 'grace_applied');
  assert.equal(gapped.json.streak.currentStreak, 3, 'grace counts completed days only');
  assert.equal(gapped.json.streak.graceRemaining, 1);
  const status = await api(`/journey/status?date=${J.d4}`, { token });
  assert.equal(status.json.completed ?? Boolean(status.json.completion), true);
  assert.equal(status.json.streak.longestStreak >= 3, true);
  assert.deepEqual(
    status.json.streak.gracedDates,
    [J.d3],
    'the calendar learns which days grace kept alive',
  );
  const nextDay = await api('/journey/status?date=2026-12-05', { token });
  assert.equal(nextDay.json.streak.state, 'fresh_start', 'a run without its as-of day is not live');
});

test('backfill is yesterday-only, bridges a live run, and closes once today completes', async () => {
  const token = await journeyUser('journey-backfill@example.test');
  await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d2, today: J.d2 }, expect: 201 });
  const bridge = await api('/journey/backfill', { method: 'POST', token, body: { localDate: J.d3, today: J.d4 }, expect: 201 });
  assert.equal(bridge.status, 201);
  assert.equal(bridge.json.completion.source, 'backfill');
  assert.equal(bridge.json.streak.state, 'continued');
  assert.equal(bridge.json.streak.currentStreak, 2, 'backfill bridges the run');
  const again = await api('/journey/backfill', { method: 'POST', token, body: { localDate: J.d3, today: J.d4 } });
  assert.equal(again.json.status, 'already_completed');
  await api('/journey/backfill', { method: 'POST', token, body: { localDate: J.d1, today: J.d4 }, expect: 400 });
  await api('/journey/complete', { method: 'POST', token, body: { localDate: J.d4, today: J.d4 }, expect: 201 });
  const closed = await api('/journey/backfill', { method: 'POST', token, body: { localDate: J.d3, today: J.d4 }, expect: 409 });
  assert.ok(closed);
});

test('journal autosaves with last-write-wins and exports in json and csv', async () => {
  const token = await journeyUser('journey-journal@example.test');
  const ts1 = '2026-12-04T09:00:00.000Z';
  const ts0 = '2026-12-04T08:30:00.000Z';
  const ts2 = '2026-12-04T09:15:00.000Z';
  const save = await api('/journey/journal', { method: 'PUT', token, body: { journeyDate: J.d4, devotionalId: 'dev-1', prompt: 'Take it to heart', body: 'draft one', updatedAt: ts1 } });
  assert.equal(save.json.status, 'saved');
  assert.equal(save.json.entry.body, 'draft one');
  const stale = await api('/journey/journal', { method: 'PUT', token, body: { journeyDate: J.d4, body: 'stale edit', updatedAt: ts0 } });
  assert.equal(stale.json.status, 'server_newer');
  assert.equal(stale.json.entry.body, 'draft one', 'older edits adopt the server copy');
  const newer = await api('/journey/journal', { method: 'PUT', token, body: { journeyDate: J.d4, body: 'draft two', updatedAt: ts2 } });
  assert.equal(newer.json.status, 'saved');
  const json = await api('/journal/export?format=json', { token });
  assert.equal(json.json.yourReflectionsAreYours, true);
  const entry = json.json.journal.find((row) => row.date === J.d4);
  assert.ok(entry && entry.body === 'draft two', 'the export carries the winning draft');
  assert.ok(!('user_id' in entry) && !('userId' in entry), 'exports carry reflections, not ids');
  const csv = await fetch(`${BASE}/journal/export?format=csv`, { headers: { Authorization: `Bearer ${token}` } });
  const text = await csv.text();
  assert.ok(csv.headers.get('content-type').includes('text/csv'));
  assert.ok(text.includes('type,date,prompt,entry') && text.includes('draft two'));
});

test('studio summaries are role-guarded and aggregate-only for mood and journey', async () => {
  const member = await journeyUser('journey-member@example.test');
  await api('/studio/mood/summary', { token: member, expect: 403 });
  await api('/studio/journey/summary', { token: member, expect: 403 });
  await api('/mood', { method: 'POST', token: member, body: { localDate: J.d4, mood: 'hopeful' } });
  await api('/journey/complete', { method: 'POST', token: member, body: { localDate: J.d4, today: J.d4 }, expect: 201 });

  const mood = await api('/studio/mood/summary?asOf=2026-12-06', { token: adminToken });
  assert.ok(mood.json.total7 >= 1);
  for (const row of mood.json.byMood)
    assert.deepEqual(Object.keys(row).sort(), ['count', 'mood'], 'mood rows carry no identities');

  const journey = await api('/studio/journey/summary?asOf=2026-12-04', { token: adminToken });
  assert.ok(journey.json.completions7 >= 3, 'the three tester runs are visible');
  assert.ok(journey.json.activeStreaks >= 1, 'a run completed today or yesterday counts as live');
  assert.ok(journey.json.completersTotal >= 3);
  assert.ok(journey.json.graceUses30 >= 1, 'the graced gap appears in aggregate');
  assert.ok(journey.json.backfills30 >= 1, 'the bridged day appears in aggregate');
  for (const row of journey.json.perDay)
    assert.deepEqual(Object.keys(row).sort(), ['count', 'date'], 'per-day rows carry no identities');
  assert.equal(journey.json.activeStreaks <= journey.json.completersTotal, true);
});

test('categories: one shared store behind the devotional editor and WhatsApp selectors', async () => {
  await api('/studio/categories', { token: readerToken, expect: 403 });
  // The migration seeds the store from historic usage on devotionals AND
  // groups; 'trust' was saved on a devotional by an earlier test.
  const list = await api('/studio/devotionals/categories', { token: editorToken });
  assert.ok(list.json.items.includes('trust'), 'the seeded devotional category is offered');
  assert.ok(!list.json.items.includes('gratitude'), 'the list starts without gratitude');

  const created = await api('/studio/categories', {
    method: 'POST',
    token: editorToken,
    body: { name: 'Grace', description: 'Unmerited favour' },
    expect: 201,
  });
  const id = created.json.item.id;
  await api('/studio/categories', { method: 'POST', token: editorToken, body: { name: 'grace ' }, expect: 409 });

  // A new category typed while saving a devotional joins the shared list.
  await api('/studio/devotionals', {
    method: 'POST',
    token: editorToken,
    body: {
      category: 'gratitude',
      bookId: 19, chapter: 100, verseStart: 1, verseEnd: 2, minutes: 5,
      en: { title: 'Give thanks', subtitle: '', reflection: 'Thanks.', application: 'Thank.', prayer: 'Thank You.', question: 'For what?' },
      sw: { title: 'Mshukuru', subtitle: '', reflection: 'Shukuru.', application: 'Shukuru.', prayer: 'Asante.', question: 'Kwa nini?' },
    },
    expect: 201,
  });
  const after = await api('/studio/devotionals/categories', { token: editorToken });
  assert.ok(after.json.items.includes('gratitude'), 'a category typed on a devotional joins the shared list');

  // Rename is case-insensitive-unique and cascades to content rows.
  await api('/studio/categories/' + id, { method: 'PUT', token: editorToken, body: { name: 'Amazing grace' } });
  const renamed = await api('/studio/categories', { token: editorToken });
  const row = renamed.json.items.find((c) => c.name === 'Amazing grace');
  assert.ok(row, 'renamed category is listed');
  await api('/studio/categories', { method: 'POST', token: editorToken, body: { name: 'amazing GRACE' }, expect: 409 });

  // Delete is guarded while a category is in use; detach clears references.
  const trustRow = renamed.json.items.find((c) => c.name === 'trust');
  assert.ok(trustRow && trustRow.devotionalsCount >= 1, 'usage counts reflect the seeded devotional');
  await api('/studio/categories/' + trustRow.id, { method: 'DELETE', token: editorToken, expect: 409 });
  const detach = await api('/studio/categories/' + trustRow.id + '?detach=1', { method: 'DELETE', token: editorToken });
  assert.equal(detach.json.ok, true);
  assert.ok(detach.json.detached >= 1);
  const final = await api('/studio/devotionals/categories', { token: editorToken });
  assert.ok(!final.json.items.includes('trust'), 'deleted category disappears from the shared list');
  await api('/studio/categories/' + id, { method: 'DELETE', token: editorToken });
});
