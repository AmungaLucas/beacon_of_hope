// Recurring delivery schedules for WhatsApp groups — the engine behind the
// studio's schedule editor. A schedule is stored as JSON on the group row:
//   { freq: 'daily',   time: '06:00' }
//   { freq: 'weekly',  time: '15:00', weeklyDays: [1,3] }      // 1 = Monday … 7 = Sunday
//   { freq: 'monthly', time: '06:00', monthlyDays: ['1','15','last'] }
//   { freq: 'custom',  cron: '0 6 * * 1,3,5' }                  // 5-field cron, EAT
// All day/time math is East Africa Time (UTC+3, no DST) because that is the
// congregation's clock; the engine converts to UTC instants for the queue.
import { ApiError } from './util.js';

export const EAT_OFFSET_MINUTES = 180;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_NAMES = { 1: 'Monday', 2: 'Tuesday', 3: 'Wednesday', 4: 'Thursday', 5: 'Friday', 6: 'Saturday', 7: 'Sunday' };

// UTC instant -> { eatDate 'YYYY-MM-DD', eatMinutes since midnight }
export function eatParts(utcMs) {
  const shifted = new Date(utcMs + EAT_OFFSET_MINUTES * 60 * 1000);
  const date = shifted.toISOString().slice(0, 10);
  const minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  // Weekday in EAT: 1970-01-01 was a Thursday; getUTCDay() 0 = Sunday.
  const dow = (shifted.getUTCDay() + 6) % 7 + 1; // 1 = Monday … 7 = Sunday
  return { date, minutes, dow, dayOfMonth: shifted.getUTCDate(), month: shifted.getUTCMonth() + 1, year: shifted.getUTCFullYear() };
}

// EAT date + minutes -> UTC instant (ISO string).
function eatToUtcMs(date, minutes) {
  const [y, m, d] = date.split('-').map(Number);
  return Date.UTC(y, m - 1, d, 0, 0) + (minutes - EAT_OFFSET_MINUTES) * 60 * 1000;
}

function addDaysIso(date, days) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// --- Validation -------------------------------------------------------
// Returns a normalized schedule or throws the field error the studio shows.
export function validateSchedule(input) {
  if (input == null) return null; // no schedule = instant publishes only
  const freq = input.freq;
  if (!['daily', 'weekly', 'monthly', 'custom'].includes(freq))
    throw new ApiError(400, 'Choose a schedule: daily, weekly, monthly or custom cron.', 'SCHEDULE_INVALID');
  if (freq === 'custom') {
    const cron = String(input.cron ?? '').trim();
    if (!isValidCron(cron))
      throw new ApiError(400, 'Use a 5-field cron — minute hour day month weekday, e.g. 0 6 * * 1,3,5.', 'SCHEDULE_INVALID');
    return { freq: 'custom', cron };
  }
  const time = String(input.time ?? '').trim();
  if (!TIME_RE.test(time))
    throw new ApiError(400, 'Set the delivery time as HH:MM (24-hour), e.g. 06:00.', 'SCHEDULE_INVALID');
  if (freq === 'weekly') {
    const days = [...new Set((Array.isArray(input.weeklyDays) ? input.weeklyDays : [])
      .map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a, b) => a - b);
    if (!days.length) throw new ApiError(400, 'Pick at least one day of the week.', 'SCHEDULE_INVALID');
    return { freq: 'weekly', time, weeklyDays: days };
  }
  if (freq === 'monthly') {
    const raw = Array.isArray(input.monthlyDays) ? input.monthlyDays : String(input.monthlyDays ?? '').split(',');
    const days = [...new Set(raw.map((part) => String(part).trim().toLowerCase()).filter(Boolean))];
    if (!days.length) throw new ApiError(400, 'Pick at least one day of the month, e.g. 1, 15 or last.', 'SCHEDULE_INVALID');
    for (const day of days) {
      if (day === 'last' || day === 'l') continue;
      const n = Number(day);
      if (!Number.isInteger(n) || n < 1 || n > 31)
        throw new ApiError(400, 'Days of the month are 1–31 or "last".', 'SCHEDULE_INVALID');
    }
    return { freq: 'monthly', time, monthlyDays: days };
  }
  return { freq: 'daily', time };
}

// Legacy rows: a bare send_time meant "daily at HH:MM".
export function parseSchedule(raw, legacySendTime = null) {
  if (raw) {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && parsed.freq) return parsed;
    } catch { /* fall through to legacy */ }
  }
  if (legacySendTime && TIME_RE.test(String(legacySendTime).trim()))
    return { freq: 'daily', time: String(legacySendTime).trim() };
  return null;
}

// --- Human description (the pill text and the modal preview) ----------
function prettyTime(time) {
  const [h, m] = time.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const hh = h % 12 || 12;
  return `${hh}:${String(m).padStart(2, '0')} ${period}`;
}

function ordinal(n) {
  const v = n % 100;
  return n + (['th', 'st', 'nd', 'rd'][(v - 20) % 10] || ['th', 'st', 'nd', 'rd'][v] || 'th');
}

export function describeSchedule(schedule) {
  if (!schedule) return 'Instant';
  if (schedule.freq === 'custom') return `Cron ${schedule.cron}`;
  const at = `at ${prettyTime(schedule.time)}`;
  if (schedule.freq === 'daily') return `Every day ${at}`;
  if (schedule.freq === 'weekly')
    return schedule.weeklyDays.map((d) => DAY_NAMES[d]).join(', ') + ` ${at}`;
  const parts = schedule.monthlyDays.map((d) => (d === 'last' ? 'last day' : ordinal(Number(d))));
  return `On the ${parts.join(' and ')} of the month ${at}`;
}

// Structured schedule -> 5-field cron (null for monthly "last", which cron
// cannot express in standard syntax — the engine handles it directly).
export function scheduleToCron(schedule) {
  if (!schedule) return null;
  if (schedule.freq === 'custom') return schedule.cron;
  const [h, m] = schedule.time.split(':').map(Number);
  if (schedule.freq === 'daily') return `${m} ${h} * * *`;
  if (schedule.freq === 'weekly')
    return `${m} ${h} * * ${schedule.weeklyDays.map((d) => (d === 7 ? 0 : d)).join(',')}`;
  if (schedule.monthlyDays.includes('last') || schedule.monthlyDays.includes('l')) return null;
  return `${m} ${h} ${schedule.monthlyDays.map(Number).join(',')} * *`;
}

// --- Cron matching (5-field; minute granularity) ----------------------
const CRON_FIELD_MAX = [59, 23, 31, 12, 7]; // dow allows 0-7 (7 = Sunday)

function cronFieldMatch(expr, value, fieldIndex) {
  for (const part of expr.split(',')) {
    const [range, stepStr] = part.split('/');
    const step = stepStr ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) return false;
    let lo;
    let hi;
    if (range === '*') {
      lo = 0;
      hi = CRON_FIELD_MAX[fieldIndex];
    } else if (range.includes('-')) {
      [lo, hi] = range.split('-').map(Number);
    } else {
      lo = hi = Number(range);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi)) return false;
    if (fieldIndex === 4) {
      // Sunday may be written 0 or 7 — try both spellings against the raw
      // range. A '*' range (0–7) must match every weekday.
      const tries = value === 0 ? [0, 7] : [value];
      if (tries.some((v) => v >= lo && v <= hi && (v - lo) % step === 0)) return true;
    } else if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
  }
  return false;
}

export function isValidCron(expr) {
  if (typeof expr !== 'string') return false;
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  // Syntax only: each comma part is `*`, `n`, `n-m`, with an optional `/step`.
  return fields.every((field, index) => {
    const max = CRON_FIELD_MAX[index];
    return field.split(',').every((part) => {
      const match = /^(\*|\d+|\d+-\d+)(\/\d+)?$/.exec(part);
      if (!match) return false;
      if (match[1] === '*') return Number(match[2]?.slice(1) ?? 1) >= 1;
      const numbers = match[1].includes('-')
        ? match[1].split('-').map(Number)
        : [Number(match[1]), Number(match[1])];
      const step = Number(match[2]?.slice(1) ?? 1);
      return (
        numbers.every((n) => Number.isInteger(n) && n >= 0 && n <= max) &&
        numbers[0] <= numbers[1] &&
        step >= 1
      );
    });
  });
}

function cronMatches(expr, utcMs) {
  const shifted = new Date(utcMs + EAT_OFFSET_MINUTES * 60 * 1000);
  const fields = expr.trim().split(/\s+/);
  return (
    cronFieldMatch(fields[0], shifted.getUTCMinutes(), 0) &&
    cronFieldMatch(fields[1], shifted.getUTCHours(), 1) &&
    cronFieldMatch(fields[2], shifted.getUTCDate(), 2) &&
    cronFieldMatch(fields[3], shifted.getUTCMonth() + 1, 3) &&
    cronFieldMatch(fields[4], shifted.getUTCDay(), 4)
  );
}

// --- Due-run window ---------------------------------------------------
// Returns UTC instants (ISO strings) scheduled inside [fromUtcMs, toUtcMs).
// Only the *time-of-day* schedule matters; the caller decides which content
// (today's devotion) rides along.
export function runsBetween(schedule, fromUtcMs, toUtcMs) {
  if (!schedule) return [];
  const runs = [];
  const startEAT = eatParts(fromUtcMs);
  if (schedule.freq === 'custom') {
    // Walk minute by minute across the window (a tick is ~1 minute; allow a
    // full day so a stopped scheduler catches up instead of skipping).
    const span = Math.min(Math.max(toUtcMs - fromUtcMs, 0), 24 * 60 * 60 * 1000);
    const minute = 60 * 1000;
    let t = Math.ceil(fromUtcMs / minute) * minute;
    const end = fromUtcMs + span;
    while (t < end && t < toUtcMs) {
      if (cronMatches(schedule.cron, t)) runs.push(new Date(t).toISOString());
      t += minute;
    }
    return runs;
  }
  const minutesOfDay = Number(schedule.time.split(':')[0]) * 60 + Number(schedule.time.split(':')[1]);
  // Candidate EAT dates: yesterday, today and tomorrow relative to the window
  // start — enough to catch a run on any window boundary.
  for (const offset of [-1, 0, 1]) {
    const date = addDaysIso(startEAT.date, offset);
    const utcMs = eatToUtcMs(date, minutesOfDay);
    if (utcMs >= fromUtcMs && utcMs < toUtcMs) runs.push(new Date(utcMs).toISOString());
  }
  if (schedule.freq === 'daily') return runs.sort();
  if (schedule.freq === 'weekly') {
    const wanted = new Set(schedule.weeklyDays);
    return runs.filter((run) => wanted.has(eatParts(Date.parse(run)).dow)).sort();
  }
  // monthly: 1-31 and/or 'last'
  const wanted = new Set(schedule.monthlyDays);
  return runs.filter((run) => {
    const parts = eatParts(Date.parse(run));
    if (wanted.has('last') || wanted.has('l'))
      if (parts.dayOfMonth === daysInMonth(parts.year, parts.month)) return true;
    return wanted.has(String(parts.dayOfMonth));
  }).sort();
}
