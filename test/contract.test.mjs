// Contract tests: the API is exercised exactly the way the mobile app and the
// studio call it, against a local SQLite database and a mock DeepSeek upstream.
// Run: npm test  (from the backend directory)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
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
      MPESA_CONSUMER_KEY: 'test',
      MPESA_CONSUMER_SECRET: 'test',
      MPESA_SHORTCODE: '174379',
      MPESA_PASSKEY: 'test',
      PAYSTACK_SECRET_KEY: 'sk_test_invalid',
      PAYSTACK_WEBHOOK_SECRET: 'whsec_test',
      GIVING_MINIMUM: '10',
      GIVING_MAXIMUM: '50000',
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
