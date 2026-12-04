// Streak engine — pure, shared, deterministic (spec: "Streak & Grace-Day Logic").
//
// Design decisions embedded here (from the fixture table):
//   1. A "day" is a local calendar date string "YYYY-MM-DD" computed on the
//      client's device timezone at completion time; this engine only sees dates.
//   2. Idempotent completion: one row per (user, local_date) — enforced by the
//      callers (DB primary key); revisits never inflate streaks.
//   3. Grace is silent and automatic: GRACE_DAYS_TOTAL = 2 per rolling 30 days.
//      Grace preserves the run between completions; it never manufactures a
//      current completion. It is applied at the next completion (retroactively).
//   4. Grace window = (asOf - 30, asOf]: a use exactly 30 days old has expired.
//   5. Streak counts completed days, not calendar span.
//   6. Backfill (pendingBackfillDate) is the caller's contract: yesterday-only,
//      closed once today is completed (enforced in the routes, not here).
//   7. Never shame: states are 'continued' | 'grace_applied' | 'fresh_start'.
//      Presentation copy maps from the state, not from numbers.

export const GRACE_DAYS_TOTAL = 2;
export const GRACE_WINDOW_DAYS = 30;
const WALK_SAFETY_DAYS = 3650;

const DAY_MS = 24 * 60 * 60 * 1000;

function parseDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return null;
  const t = Date.parse(`${dateStr}T00:00:00Z`);
  return Number.isNaN(t) ? null : t;
}

export function isValidDate(dateStr) {
  return parseDate(dateStr) !== null;
}

function toDateString(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Add n days (negative allowed) to a YYYY-MM-DD string. */
export function addDays(dateStr, n) {
  const t = parseDate(dateStr);
  if (t === null) throw new Error(`invalid date: ${dateStr}`);
  return toDateString(t + n * DAY_MS);
}

/** Calendar days from a to b (b later than a gives a positive number). */
export function daysBetween(a, b) {
  const ta = parseDate(a);
  const tb = parseDate(b);
  if (ta === null || tb === null) throw new Error(`invalid date: ${a} / ${b}`);
  return Math.round((tb - ta) / DAY_MS);
}

/** Grace uses that still count against the budget as of asOf.
 *  Window is (asOf - 30, asOf]: exactly-30-days-old has expired. */
export function graceUsedInWindow(graceUses, asOf) {
  return graceUses.filter((d) => {
    const age = daysBetween(d, asOf);
    return age >= 0 && age < GRACE_WINDOW_DAYS;
  }).length;
}

/**
 * The single source of truth for "did the streak count?".
 *
 * @param {object} input
 *   completions        string[]  local dates completed (ascending or unsorted)
 *   graceUses          string[]  local dates already covered by grace
 *   asOf               string    the local date we present ("today")
 *   pendingBackfillDate string?  yesterday when a backfill is in progress
 * @returns {object}
 *   state            'continued' | 'grace_applied' | 'fresh_start'
 *   currentStreak    completed days in the live run (grace days not counted)
 *   graceUsedNow     gaps covered by grace in this pass
 *   graceRemaining   budget left after this pass
 *   gracedDates      the gap dates this pass covered (caller persists them)
 *   lastCompleted    latest real completion date, or null
 */
export function recomputeStreak(input) {
  const {
    completions = [],
    graceUses = [],
    asOf,
    pendingBackfillDate = null,
  } = input;

  if (!isValidDate(asOf)) throw new Error(`invalid asOf date: ${asOf}`);
  if (pendingBackfillDate !== null && !isValidDate(pendingBackfillDate))
    throw new Error(`invalid pendingBackfillDate: ${pendingBackfillDate}`);

  const completedSet = new Set(completions.filter(isValidDate));
  const graceBudgetTotal = GRACE_DAYS_TOTAL;
  const usedInWindow = graceUsedInWindow(graceUses, asOf);
  const budget = Math.max(0, graceBudgetTotal - usedInWindow);

  const realDates = [...completedSet].sort();
  const earliestReal = realDates.length ? realDates[0] : null;
  const lastCompleted = realDates.length ? realDates[realDates.length - 1] : null;

  // Where does the walk start?
  //  - today completed            -> walk from today (A1..B6)
  //  - backfill pending           -> walk from yesterday, provisionally complete (A5b, E3)
  //  - nothing live               -> fresh start; grace never manufactures a run (A4, A5, E5, B6b)
  const asOfCompleted = completedSet.has(asOf);
  const backfillSet = pendingBackfillDate !== null;
  let walkStart = null;
  if (asOfCompleted) walkStart = asOf;
  else if (backfillSet) walkStart = pendingBackfillDate;
  if (walkStart === null) {
    return {
      state: 'fresh_start',
      currentStreak: 0,
      graceUsedNow: 0,
      graceRemaining: budget,
      gracedDates: [],
      lastCompleted,
      longestStreak: computeLongestStreak(completedSet, new Set(graceUses)),
    };
  }

  // Walk backward day by day. Grace only bridges gaps that sit between real
  // completions — it never reaches past the first completion, and never
  // manufactures one (realCount must be > 0 before a gap may be graced).
  let streak = 0;
  let realCount = 0;
  let graceConsumed = 0;
  const gracedDates = [];
  let cursor = walkStart;

  while (true) {
    const isReal = completedSet.has(cursor);
    const isProvisional = cursor === pendingBackfillDate && !isReal;

    if (isReal || isProvisional) {
      streak += 1;
      if (isReal) realCount += 1;
    } else {
      const beyondEarliest = earliestReal !== null && daysBetween(cursor, earliestReal) > 0;
      if (realCount === 0 || beyondEarliest || graceConsumed >= budget) break;
      graceConsumed += 1;
      gracedDates.push(cursor);
    }

    cursor = addDays(cursor, -1);
    if (earliestReal !== null && daysBetween(cursor, earliestReal) > 0) break; // passed the run's start
    if (daysBetween(cursor, asOf) > WALK_SAFETY_DAYS) break; // safety bound
  }

  // State mapping.
  let state;
  if (backfillSet) {
    // The backfilled day anchors the walk but does not count as a "real" run
    // member: E3 (backfill bridges a prior run) is continued; E5 (backfill with
    // no prior completions) stays fresh_start — backfilling alone never
    // creates a current streak.
    const startedAtBackfill = walkStart === pendingBackfillDate;
    const realRunDays = streak - (startedAtBackfill ? 1 : 0);
    state = realRunDays >= 1 ? 'continued' : 'fresh_start';
  } else {
    state = graceConsumed > 0 ? 'grace_applied' : 'continued';
  }
  if (state === 'fresh_start') streak = 0;

  return {
    state,
    currentStreak: streak,
    graceUsedNow: graceConsumed,
    graceRemaining: Math.max(0, budget - graceConsumed),
    gracedDates,
    lastCompleted,
    longestStreak: computeLongestStreak(completedSet, new Set(graceUses)),
  };
}

/**
 * Longest streak ever: the longest chain of consecutive local dates where each
 * date is either a completion or a recorded grace use. Never decremented; a
 * broken streak leaves it untouched (H1/H2).
 */
export function computeLongestStreak(completedSet, gracedSet) {
  const all = [...new Set([...completedSet, ...gracedSet])].sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const d of all) {
    run = prev !== null && daysBetween(prev, d) === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = d;
  }
  return longest;
}
