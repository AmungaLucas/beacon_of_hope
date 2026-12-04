// Streak engine fixture suite — the contract between client and server.
// Each test maps to a fixture row in "Streak Engine — Test Fixture Table".
// Run: npm test  (node --test)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recomputeStreak, graceUsedInWindow, addDays, daysBetween } from '../src/streak.js';

const D = (n) => `2026-12-${String(n).padStart(2, '0')}`;

function run(completions, asOf, opts = {}) {
  return recomputeStreak({ completions, graceUses: opts.graceUses ?? [], asOf, pendingBackfillDate: opts.pendingBackfillDate ?? null });
}

// --- A. Baseline cases ---
test('A1: no completions -> fresh_start, streak 0, grace untouched', () => {
  const r = run([], D(4));
  assert.equal(r.state, 'fresh_start');
  assert.equal(r.currentStreak, 0);
  assert.equal(r.graceRemaining, 2);
  assert.equal(r.graceUsedNow, 0);
});

test('A2: first-ever completion today -> continued, streak 1, no grace consumed', () => {
  const r = run([D(4)], D(4));
  assert.equal(r.state, 'continued');
  assert.equal(r.currentStreak, 1);
  assert.equal(r.graceRemaining, 2);
});

test('A3: contiguous run -> continued, streak 3', () => {
  const r = run([D(2), D(3), D(4)], D(4));
  assert.equal(r.state, 'continued');
  assert.equal(r.currentStreak, 3);
  assert.equal(r.graceRemaining, 2);
});

test('A4: no completion today, no backfill -> fresh_start (walk starts at as-of)', () => {
  const r = run([D(2), D(3), D(4)], D(5));
  assert.equal(r.state, 'fresh_start');
  assert.equal(r.currentStreak, 0);
  assert.equal(r.graceRemaining, 2);
});

test('A5: gap yesterday, as-of incomplete -> fresh_start; grace cannot manufacture a run', () => {
  const r = run([D(1), D(2)], D(4));
  assert.equal(r.state, 'fresh_start');
  assert.equal(r.currentStreak, 0);
  assert.equal(r.graceRemaining, 2);
});

test('A5b: backfill of yesterday with a live run -> continued, streak 3, no grace', () => {
  const r = run([D(1), D(2)], D(4), { pendingBackfillDate: D(3) });
  assert.equal(r.state, 'continued');
  assert.equal(r.currentStreak, 3);
  assert.equal(r.graceRemaining, 2);
  assert.equal(r.graceUsedNow, 0);
});

test('A5c/B1/B6: one gap covered by grace -> grace_applied, streak counts completed days only', () => {
  const r = run([D(1), D(2), D(4)], D(4));
  assert.equal(r.state, 'grace_applied');
  assert.equal(r.currentStreak, 3); // 12-01, 12-02, 12-04 (span is 4 days, count is 3)
  assert.equal(r.graceRemaining, 1);
  assert.deepEqual(r.gracedDates, [D(3)]);
});

// --- B. Grace-day cases ---
test('B2: grace persists across subsequent completions', () => {
  const r = run([D(1), D(2), D(4), D(5)], D(5));
  assert.equal(r.state, 'grace_applied');
  assert.equal(r.currentStreak, 4);
  assert.equal(r.graceRemaining, 1);
});

test('B3: gap earlier in the run -> grace_applied', () => {
  const r = run([D(1), D(3), D(4)], D(4));
  assert.equal(r.state, 'grace_applied');
  assert.equal(r.currentStreak, 3);
  assert.equal(r.graceRemaining, 1);
});

test('B4: two gaps, budget exhausted -> grace_applied, grace rem 0', () => {
  const r = run([D(1), D(3), D(5)], D(5));
  assert.equal(r.state, 'grace_applied');
  assert.equal(r.currentStreak, 3);
  assert.equal(r.graceRemaining, 0);
});

test('B5: three gaps, only two covered; walk stops at the uncovered one; older run orphaned', () => {
  const r = run([D(1), D(3), D(5), D(7)], D(7));
  assert.equal(r.state, 'grace_applied');
  assert.equal(r.currentStreak, 3); // 12-03, 12-05, 12-07 (12-01 orphaned)
  assert.equal(r.graceRemaining, 0);
  assert.deepEqual(r.gracedDates, [D(6), D(4)]);
});

// --- C. Grace budget window (rolling 30 days) ---
test('C1: both uses inside window -> rem 0', () => {
  assert.equal(graceUsedInWindow(['2026-11-10', '2026-11-15'], D(4)), 2);
  const r = run([], D(4), { graceUses: ['2026-11-10', '2026-11-15'] });
  assert.equal(r.graceRemaining, 0);
});

test('C2: both uses outside window -> rem 2', () => {
  const r = run([], D(4), { graceUses: ['2026-10-01', '2026-10-15'] });
  assert.equal(r.graceRemaining, 2);
});

test('C5: exactly 30 days old expires; 29 days old active -> rem 1', () => {
  const r = run([], D(4), { graceUses: ['2026-11-04', '2026-11-05'] });
  assert.equal(r.graceRemaining, 1);
});

test('C6: both active -> rem 0', () => {
  const r = run([], D(4), { graceUses: ['2026-11-05', '2026-11-06'] });
  assert.equal(r.graceRemaining, 0);
});

test('C7: both expired -> rem 2', () => {
  const r = run([], D(4), { graceUses: ['2026-11-03', '2026-11-04'] });
  assert.equal(r.graceRemaining, 2);
});

// --- D. Idempotency (engine side: duplicate completion dates are one day) ---
test('D1: recomputing with a duplicate completion changes nothing', () => {
  const a = run([D(4)], D(4));
  const b = run([D(4), D(4)], D(4));
  assert.deepEqual({ ...a }, { ...b });
});

// --- E. Backfill rules (engine side of E3/E5; window rules live in the route) ---
test('E3: backfill bridges yesterday -> continued, streak 2', () => {
  const r = run([D(2)], D(4), { pendingBackfillDate: D(3) });
  assert.equal(r.state, 'continued');
  assert.equal(r.currentStreak, 2);
  assert.equal(r.graceRemaining, 2);
});

test('E5: backfill alone with no prior run -> fresh_start (backfill does not create a streak)', () => {
  const r = run([], D(4), { pendingBackfillDate: D(3) });
  assert.equal(r.state, 'fresh_start');
  assert.equal(r.currentStreak, 0);
  assert.equal(r.graceRemaining, 2);
});

test('E3-post: after the backfill row exists (bridging a prior run) -> continued', () => {
  const r = run([D(2), D(3)], D(4), { pendingBackfillDate: D(3) });
  assert.equal(r.state, 'continued');
  assert.equal(r.currentStreak, 2);
  assert.equal(r.graceRemaining, 2);
});

test('E5-post: after a lone backfill row exists -> still fresh_start until today completes', () => {
  const r = run([D(3)], D(4), { pendingBackfillDate: D(3) });
  assert.equal(r.state, 'fresh_start');
  assert.equal(r.currentStreak, 0);
  assert.equal(r.graceRemaining, 2);
});

// --- Date helpers the routes rely on ---
test('addDays and daysBetween behave across month boundaries', () => {
  assert.equal(addDays('2026-12-01', -1), '2026-11-30');
  assert.equal(daysBetween('2026-11-04', '2026-12-04'), 30);
  assert.equal(daysBetween('2026-12-04', '2026-12-04'), 0);
});

// --- H. Longest-streak preservation ---
test('H1: longest records the historical run while current is shorter', () => {
  const r = recomputeStreak({
    completions: ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04', D(2), D(3), D(4)],
    graceUses: [],
    asOf: D(4),
  });
  assert.equal(r.currentStreak, 3);
  assert.equal(r.longestStreak, 4);
});

test('H2: a broken streak never decrements longest', () => {
  const r = recomputeStreak({
    completions: ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04'],
    graceUses: [],
    asOf: D(6), // nothing completed 12-05 or 12-06
  });
  assert.equal(r.currentStreak, 0);
  assert.equal(r.longestStreak, 4);
});

// --- I. Presentation mapping: states are fixed strings, copy maps from state ---
test('I: only the three documented states are ever returned', () => {
  const states = new Set(
    [
      run([], D(4)).state,
      run([D(4)], D(4)).state,
      run([D(1), D(2), D(4)], D(4)).state,
      run([D(1), D(2)], D(4), { pendingBackfillDate: D(3) }).state,
      run([], D(4), { pendingBackfillDate: D(3) }).state,
    ],
  );
  assert.deepEqual([...states].sort(), ['continued', 'fresh_start', 'grace_applied']);
});
