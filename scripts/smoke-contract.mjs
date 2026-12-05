// Contract smoke: exercises the exact endpoints the mobile app calls, in the
// order a real session happens. Run the API first (node test/run-server.mjs)
// or point BASE_URL at a deployed environment:
//   BASE_URL=https://beacon.jobready.co.ke/api/v1 node scripts/smoke-contract.mjs
// Exits non-zero on any failure, so CI or a post-deploy hook can gate on it.
const BASE = (process.env.BASE_URL ?? 'http://localhost:4310') + '/api/v1';

let passed = 0;
let failed = 0;

function check(name, condition, detail = '') {
  if (condition) {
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
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await response.json();
  } catch {
    /* non-JSON body — the checks below see null */
  }
  return { status: response.status, json };
}

const email = `smoke-${Date.now()}@smoke.beacon`;

console.log(`Smoke against ${BASE}\n`);

// 1. The health the app and dashboards ping first.
{
  const { status, json } = await call('/health');
  check('GET /health identifies the API', status === 200 && json?.service === 'beacon-of-hope-api', `status ${status}`);
}
{
  const { status, json } = await call('/config');
  check('GET /config returns app settings', status === 200 && json && typeof json === 'object', `status ${status}`);
}

// 2. The home screen's content sources.
{
  const { status, json } = await call('/devotionals');
  const empty = Array.isArray(json) && json.length === 0;
  check(
    'GET /devotionals serves readings',
    status === 200 && Array.isArray(json),
    `status ${status}`,
  );
  if (empty) console.log('  ⚠ No published devotionals yet — publish from the studio, the app shows its seeds meanwhile');
  if (Array.isArray(json) && json.length) {
    const { status: detailStatus } = await call(`/devotionals/${encodeURIComponent(json[0].id)}`);
    check('GET /devotionals/:id serves the reader detail', detailStatus === 200, `status ${detailStatus}`);
  }
}
{
  const { status, json } = await call('/inspirations');
  check('GET /inspirations serves the Inspiration tab', status === 200 && json !== undefined, `status ${status}`);
}

// 3. A member registers, then walks the journey — the streak loop.
let token = null;
const today = new Date().toISOString().slice(0, 10);
{
  const { status, json } = await call('/auth/register', {
    method: 'POST',
    body: { name: 'Smoke Check', email, password: 'smoke-test-1234' },
  });
  token = json?.token ?? json?.accessToken ?? null;
  check('POST /auth/register issues a session', (status === 200 || status === 201) && Boolean(token), `status ${status}`);
}
{
  const { status, json } = await call('/auth/me', { token });
  check('GET /auth/me resolves the session', status === 200 && (json?.user?.email === email || json?.email === email), `status ${status}`);
}
{
  const { status } = await call(`/journey/status?date=${today}`, { token });
  check('GET /journey/status reads the member day', status === 200, `status ${status}`);
}
{
  const { status } = await call('/mood', {
    method: 'POST',
    token,
    body: { mood: 'peaceful', note: '', localDate: today },
  });
  check('POST /mood saves the heart check-in', status === 200 || status === 201, `status ${status}`);
}
{
  const { status, json } = await call('/journey/complete', {
    method: 'POST',
    token,
    body: { localDate: today, tzOffset: 180, source: 'journey' },
  });
  const streak = json?.streak?.currentStreak;
  check('POST /journey/complete starts the streak', (status === 200 || status === 201) && streak >= 1, `status ${status}, streak ${streak}`);
}
{
  const { status, json } = await call(`/journey/status?date=${today}`, { token });
  check('GET /journey/status reflects the streak', status === 200 && (json?.streak?.currentStreak ?? 0) >= 1, `streak ${json?.streak?.currentStreak}`);
}
{
  const { status } = await call('/journey/journal', {
    method: 'PUT',
    token,
    body: {
      journeyDate: today,
      updatedAt: new Date().toISOString(),
      body: 'Smoke entry — the Word met me today.',
      devotionalId: '',
      prompt: '',
    },
  });
  check('PUT /journey/journal saves an entry', status === 200 || status === 201, `status ${status}`);
}
{
  const { status } = await call('/journal/export?format=json', { token });
  check('GET /journal/export streams the journal', status === 200, `status ${status}`);
}

// 4. Scripture + community. The passage proxy is licensed — members only;
// without an upstream key it degrades to 503 and the app's offline pack
// carries the reading, so 503 is a warning, not a broken contract.
{
  const { status, json } = await call('/bible/passage?reference=John%2011:28-29', { token });
  if (status === 503) {
    console.log('  ⚠ Bible proxy has no upstream key here — the app falls back to the offline pack');
  } else {
    check('GET /bible/passage fetches verses for a member', status === 200 && json !== undefined, `status ${status}`);
  }
}
{
  const { status, json } = await call('/bible/thoughts/verse?bookId=43&chapter=11&verse=28');
  check('GET /bible/thoughts/verse lists a verse thread', status === 200 && json !== undefined, `status ${status}`);
}

// 5. CORS: the dashboard and web build live in browsers. A '*' default is
// acceptable in dev; production must set CORS_ORIGINS (see DEPLOY.md).
{
  const response = await fetch(BASE + '/health', { headers: { Origin: 'https://not-allowed.example' } });
  const allowed = response.headers.get('access-control-allow-origin');
  if (allowed) {
    console.log('  ⚠ CORS echoes any origin — set CORS_ORIGINS in production env');
  } else {
    check('CORS ignores unknown origins', true);
  }
}
{
  const response = await fetch(BASE + '/health', { method: 'OPTIONS', headers: { Origin: 'https://not-allowed.example' } });
  check('CORS preflight answers safely', response.status === 204, `status ${response.status}`);
}

// 6. Last of all: the Play Store requires a working self-service deletion path.
{
  const { status, json } = await call('/auth/me', { method: 'DELETE', token });
  check('DELETE /auth/me erases the account', status === 200 && json?.status === 'deleted', `status ${status}`);
  const after = await call('/auth/me', { token });
  check('the deleted session no longer resolves', after.status === 401, `status ${after.status}`);
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
