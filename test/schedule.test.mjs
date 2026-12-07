// Unit tests for the recurring WhatsApp schedule engine (src/schedule.js).
// All day/time math is East Africa Time: 06:00 EAT == 03:00 UTC.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  describeSchedule,
  eatParts,
  isValidCron,
  parseSchedule,
  runsBetween,
  scheduleToCron,
  validateSchedule,
} from '../src/schedule.js';

// 2026-12-07 is a Monday. 03:00Z == 06:00 EAT.
const MONDAY_0300Z = Date.parse('2026-12-07T03:00:00.000Z');
const MONDAY_NOON = Date.parse('2026-12-07T12:00:00.000Z');
const TUESDAY_NOON = Date.parse('2026-12-08T12:00:00.000Z');

function windowAround(utcIso, spanMs = 60 * 1000) {
  const t = Date.parse(utcIso);
  return [t - spanMs / 2, t + spanMs / 2];
}

test('eatParts converts UTC instants to EAT clock parts', () => {
  const parts = eatParts(MONDAY_0300Z);
  assert.equal(parts.date, '2026-12-07');
  assert.equal(parts.minutes, 360); // 06:00
  assert.equal(parts.dow, 1); // Monday in EAT
});

test('daily schedule fires at its EAT time every day', () => {
  const schedule = { freq: 'daily', time: '06:00' };
  const runs = runsBetween(schedule, ...windowAround('2026-12-07T03:00:00.000Z'));
  assert.equal(runs.length, 1);
  assert.equal(runs[0], '2026-12-07T03:00:00.000Z');
  // The same window on Tuesday also catches (the schedule repeats).
  const tuesday = runsBetween(schedule, ...windowAround('2026-12-08T03:00:00.000Z'));
  assert.equal(tuesday[0], '2026-12-08T03:00:00.000Z');
  // A window far from the slot sees nothing.
  assert.equal(runsBetween(schedule, ...windowAround('2026-12-07T09:00:00.000Z')).length, 0);
});

test('weekly schedule only fires on the chosen weekdays', () => {
  const schedule = { freq: 'weekly', time: '15:00', weeklyDays: [1] }; // Mondays
  const monday = runsBetween(schedule, ...windowAround('2026-12-07T12:00:00.000Z'));
  assert.equal(monday[0], '2026-12-07T12:00:00.000Z'); // 15:00 EAT
  const tuesday = runsBetween(schedule, ...windowAround('2026-12-08T12:00:00.000Z'));
  assert.equal(tuesday.length, 0);
  const multi = { freq: 'weekly', time: '07:30', weeklyDays: [1, 3, 5] };
  const wednesday = runsBetween(multi, ...windowAround('2026-12-09T04:30:00.000Z'));
  assert.equal(wednesday.length, 1);
});

test('monthly schedule supports 1–31 and "last"', () => {
  const firstAndLast = { freq: 'monthly', time: '06:00', monthlyDays: ['1', 'last'] };
  // 2026-12-01 06:00 EAT == 2026-12-01T03:00Z (the 1st *in EAT*).
  const first = runsBetween(firstAndLast, ...windowAround('2026-12-01T03:00:00.000Z'));
  assert.equal(first.length, 1);
  // December has 31 days: 31 Dec 06:00 EAT == 2026-12-31T03:00Z.
  const last = runsBetween(firstAndLast, ...windowAround('2026-12-31T03:00:00.000Z'));
  assert.equal(last.length, 1);
  // The 30th is not the last day of December.
  const notLast = runsBetween(firstAndLast, ...windowAround('2026-12-30T03:00:00.000Z'));
  assert.equal(notLast.length, 0);
  // November 30 IS the last day of November.
  const novLast = runsBetween(firstAndLast, ...windowAround('2026-11-30T03:00:00.000Z'));
  assert.equal(novLast.length, 1);
  const mid = { freq: 'monthly', time: '06:00', monthlyDays: ['15'] };
  assert.equal(runsBetween(mid, ...windowAround('2026-12-15T03:00:00.000Z')).length, 1);
});

test('custom cron fires per the 5-field expression (EAT clock)', () => {
  const schedule = { freq: 'custom', cron: '0 6 * * 1,3,5' }; // Mon/Wed/Fri 06:00 EAT
  assert.equal(runsBetween(schedule, ...windowAround('2026-12-07T03:00:00.000Z')).length, 1); // Mon
  assert.equal(runsBetween(schedule, ...windowAround('2026-12-09T03:00:00.000Z')).length, 1); // Wed
  assert.equal(runsBetween(schedule, ...windowAround('2026-12-08T03:00:00.000Z')).length, 0); // Tue
  // Sunday written as 7 or 0 both match.
  assert.equal(isValidCron('0 6 * * 7'), true);
  assert.equal(isValidCron('*/15 6 * * *'), true);
  assert.equal(isValidCron('60 6 * * *'), false);
  assert.equal(isValidCron('0 6 * *'), false);
  assert.equal(isValidCron('nope 6 * * *'), false);
});

test('a catch-up window finds past slots (cron, minute walk)', () => {
  const schedule = { freq: 'custom', cron: '0 6 * * *' };
  // Window of a whole day starting right after 06:00 EAT yesterday:
  // the 06:00 slot of *today* must be found even though it is hours ahead
  // inside the window — but nothing beyond 24h is ever reported.
  const from = Date.parse('2026-12-07T03:05:00.000Z');
  const runs = runsBetween(schedule, from, from + 24 * 60 * 60 * 1000);
  assert.deepEqual(runs, ['2026-12-08T03:00:00.000Z']);
});

test('validation normalizes and rejects bad input', () => {
  assert.deepEqual(validateSchedule({ freq: 'daily', time: '06:00' }), { freq: 'daily', time: '06:00' });
  assert.deepEqual(validateSchedule({ freq: 'weekly', time: '15:00', weeklyDays: [1, 1, 3] }),
    { freq: 'weekly', time: '15:00', weeklyDays: [1, 3] });
  assert.deepEqual(validateSchedule({ freq: 'monthly', time: '06:00', monthlyDays: '1, last' }),
    { freq: 'monthly', time: '06:00', monthlyDays: ['1', 'last'] });
  assert.deepEqual(validateSchedule({ freq: 'custom', cron: '0 6 * * 1,3,5' }),
    { freq: 'custom', cron: '0 6 * * 1,3,5' });
  assert.equal(validateSchedule(null), null);
  assert.throws(() => validateSchedule({ freq: 'daily', time: '6am' }), /HH:MM/);
  assert.throws(() => validateSchedule({ freq: 'weekly', time: '06:00', weeklyDays: [] }), /day of the week/);
  assert.throws(() => validateSchedule({ freq: 'monthly', time: '06:00', monthlyDays: '32' }), /1–31/);
  assert.throws(() => validateSchedule({ freq: 'custom', cron: 'bad' }), /5-field cron/);
  assert.throws(() => validateSchedule({ freq: 'hourly' }), /daily, weekly, monthly or custom/);
});

test('legacy send_time reads as a daily schedule', () => {
  assert.deepEqual(parseSchedule(null, '06:00'), { freq: 'daily', time: '06:00' });
  assert.deepEqual(parseSchedule('{"freq":"weekly","time":"15:00","weeklyDays":[1]}', '06:00'),
    { freq: 'weekly', time: '15:00', weeklyDays: [1] });
  assert.equal(parseSchedule(null, null), null);
  assert.equal(parseSchedule('not json', null), null);
});

test('descriptions read like a person wrote them', () => {
  assert.equal(describeSchedule({ freq: 'daily', time: '06:00' }), 'Every day at 6:00 AM');
  assert.equal(describeSchedule({ freq: 'weekly', time: '15:00', weeklyDays: [1] }), 'Monday at 3:00 PM');
  assert.equal(describeSchedule({ freq: 'weekly', time: '07:30', weeklyDays: [1, 3, 5] }),
    'Monday, Wednesday, Friday at 7:30 AM');
  assert.equal(describeSchedule({ freq: 'monthly', time: '06:00', monthlyDays: ['1', 'last'] }),
    'On the 1st and last day of the month at 6:00 AM');
  assert.equal(describeSchedule({ freq: 'monthly', time: '12:00', monthlyDays: ['15'] }),
    'On the 15th of the month at 12:00 PM');
  assert.equal(describeSchedule({ freq: 'custom', cron: '0 6 * * 1,3,5' }), 'Cron 0 6 * * 1,3,5');
  assert.equal(describeSchedule(null), 'Instant');
});

test('cron conversion covers daily, weekly and plain monthly', () => {
  assert.equal(scheduleToCron({ freq: 'daily', time: '06:00' }), '0 6 * * *');
  assert.equal(scheduleToCron({ freq: 'weekly', time: '15:00', weeklyDays: [1, 7] }), '0 15 * * 1,0');
  assert.equal(scheduleToCron({ freq: 'monthly', time: '06:00', monthlyDays: ['1', '15'] }), '0 6 1,15 * *');
  // "last" is not expressible in standard cron — the engine handles it.
  assert.equal(scheduleToCron({ freq: 'monthly', time: '06:00', monthlyDays: ['last'] }), null);
  assert.equal(scheduleToCron({ freq: 'custom', cron: '30 5 * * 2' }), '30 5 * * 2');
});
