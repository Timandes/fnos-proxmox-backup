import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

const subject = await import('./proxmox-backup-schedule.mjs').catch(() => ({}));
const invalid = (error) => error.code === 'invalid_schedule' && error.status === 400;

test('schedule parsing requires explicit enablement and copies only valid daily settings', () => {
  assert.equal(typeof subject.parseSchedule, 'function');
  assert.deepEqual(subject.parseSchedule({ enabled: false }), { enabled: false });
  const value = { enabled: true, time: '09:05', timeZone: 'Asia/Shanghai' };
  assert.deepEqual(subject.parseSchedule(value), value);
  assert.notEqual(subject.parseSchedule(value), value);
  assert.deepEqual(subject.parseSchedule({ enabled: true, time: '00:00', timeZone: 'UTC' }),
    { enabled: true, time: '00:00', timeZone: 'UTC' });
});

test('schedule parsing rejects malformed, partial, unknown and extra fields', () => {
  assert.equal(typeof subject.parseSchedule, 'function');
  for (const value of [[], {}, true, { enabled: 1 }, { enabled: false, secret: 'synthetic' },
    { enabled: true }, { enabled: true, time: '09:00' }, { enabled: true, timeZone: 'UTC' },
    ...['9:00', '24:00', '23:60', '00:0', '00:00:00', ' 09:00', '09:00\n', 900, null].map(time =>
      ({ enabled: true, time, timeZone: 'UTC' })),
    ...['', 'Mars/Olympus', '+08:00', 'GMT+8', null, 8].map(timeZone =>
      ({ enabled: true, time: '09:00', timeZone })),
    { enabled: true, time: '09:00', timeZone: 'UTC', nextRunAt: '2030-01-01' },
    { enabled: false, time: 'bad', timeZone: 'UTC' },
  ]) assert.throws(() => subject.parseSchedule(value), invalid, JSON.stringify(value));
});

test('disabled schedule has no next occurrence', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  assert.equal(subject.nextOccurrence({ enabled: false }, Date.UTC(2026, 0, 1)), null);
});

test('next occurrence is strictly later than the instant including seconds and milliseconds', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  const schedule = { enabled: true, time: '12:00', timeZone: 'UTC' };
  for (const [after, expected] of [
    ['2026-12-06T11:59:59.999Z', '2026-12-06T12:00:00.000Z'],
    ['2026-12-06T12:00:00.000Z', '2026-12-07T12:00:00.000Z'],
    ['2026-12-06T12:00:00.001Z', '2026-12-07T12:00:00.000Z'],
    ['2026-12-31T23:59:59.999Z', '2027-01-01T12:00:00.000Z'],
  ]) assert.equal(subject.nextOccurrence(schedule, new Date(after)), expected);
  assert.equal(subject.nextOccurrence(schedule, Date.parse('2026-12-06T11:59:59Z')),
    '2026-12-06T12:00:00.000Z');
});

test('Shanghai local midnight crosses UTC calendar dates and leap days', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  const schedule = { enabled: true, time: '00:00', timeZone: 'Asia/Shanghai' };
  assert.equal(subject.nextOccurrence(schedule, new Date('2028-02-28T16:00:00Z')),
    '2028-02-29T16:00:00.000Z');
  assert.equal(subject.nextOccurrence(schedule, new Date('2026-12-05T15:59:59Z')),
    '2026-12-05T16:00:00.000Z');
});

test('spring DST gap skips the nonexistent local time rather than shifting it', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  const schedule = { enabled: true, time: '02:30', timeZone: 'America/New_York' };
  assert.equal(subject.nextOccurrence(schedule, new Date('2026-03-07T07:30:00Z')),
    '2026-03-09T06:30:00.000Z');
  assert.equal(subject.nextOccurrence(schedule, new Date('2026-03-08T06:59:00Z')),
    '2026-03-09T06:30:00.000Z');
});

test('autumn DST overlap selects the first local occurrence once per day', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  const schedule = { enabled: true, time: '01:30', timeZone: 'America/New_York' };
  assert.equal(subject.nextOccurrence(schedule, new Date('2026-11-01T05:29:59Z')),
    '2026-11-01T05:30:00.000Z');
  for (const after of ['2026-11-01T05:30:00Z', '2026-11-01T06:00:00Z', '2026-11-01T06:30:00Z']) {
    assert.equal(subject.nextOccurrence(schedule, new Date(after)), '2026-11-02T06:30:00.000Z');
  }
});

test('half-hour DST changes and a wholly skipped local date remain correct', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  assert.equal(subject.nextOccurrence({ enabled: true, time: '02:15', timeZone: 'Australia/Lord_Howe' },
    new Date('2026-10-03T15:00:00Z')), '2026-10-04T15:15:00.000Z');
  assert.equal(subject.nextOccurrence({ enabled: true, time: '12:00', timeZone: 'Pacific/Apia' },
    new Date('2011-12-29T22:00:00Z')), '2011-12-30T22:00:00.000Z');
});

test('invalid calculation instants fail closed', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  for (const value of [new Date(NaN), NaN, Infinity, -Infinity, '2026-12-06', null, undefined]) {
    assert.throws(() => subject.nextOccurrence({ enabled: true, time: '12:00', timeZone: 'UTC' }, value), invalid);
  }
});

test('due decisions wait, run once within the window, or discard missed and blocked work', () => {
  assert.equal(typeof subject.dueDecision, 'function');
  const nextRunAt = '2026-12-06T12:00:00.000Z';
  for (const [offset, busy, expected] of [
    [-1, false, 'wait'], [-1, true, 'wait'], [0, false, 'run'], [59999, false, 'run'],
    [0, true, 'blocked'], [59999, true, 'blocked'], [60000, false, 'missed'],
    [60000, true, 'missed'], [86400000, false, 'missed'],
  ]) assert.equal(subject.dueDecision({ nextRunAt, now: Date.parse(nextRunAt) + offset, busy }), expected);
  assert.equal(subject.dueDecision({ nextRunAt, now: new Date(nextRunAt) }), 'run');
  assert.equal(subject.dueDecision({ nextRunAt: null, now: Date.now() }), 'wait');
});

test('due decisions reject invalid persisted dates and clock values', () => {
  assert.equal(typeof subject.dueDecision, 'function');
  for (const value of [
    { nextRunAt: 'invalid', now: Date.now() },
    { nextRunAt: '2026-12-06T12:00:00Z', now: NaN },
    { nextRunAt: '2026-12-06T12:00:00Z', now: Date.now(), busy: 'false' },
  ]) assert.throws(() => subject.dueDecision(value), invalid);
});

test('cached next-occurrence calculations remain practical for many daily tasks', () => {
  assert.equal(typeof subject.nextOccurrence, 'function');
  const start = performance.now();
  for (let index = 0; index < 1000; index += 1) {
    const result = subject.nextOccurrence({ enabled: true,
      time: `${String(index % 24).padStart(2, '0')}:${String(index % 60).padStart(2, '0')}`,
      timeZone: 'America/New_York' }, Date.parse('2026-11-01T06:00:00Z'));
    assert.ok(result > '2026-11-01T06:00:00.000Z');
  }
  assert.ok(performance.now() - start < 3000, '1,000 local task calculations should take under 3 seconds');
});

test('simple_modes_compile_to_framework_patterns', () => {
  assert.equal(typeof subject.compileSchedule, 'function');
  for (const [simple, expression] of [
    [{ frequency: 'daily', time: '02:00' }, '0 0 2 * * *'],
    [{ frequency: 'weekly', time: '02:00', weekDays: [1, 7] }, '0 0 2 * * 1,0'],
    [{ frequency: 'monthly', time: '02:00', monthDay: 'last' }, '0 0 2 L * *'],
  ]) assert.deepEqual(subject.compileSchedule({ enabled: true, mode: 'simple', timeZone: 'UTC', simple }), { expression, timeZone: 'UTC' });
});

test('raw_cron_has_no_minute_only_gate', () => {
  assert.equal(typeof subject.compileSchedule, 'function');
  for (const expression of ['*/10 * * * *', '0 */10 * * * *', '*/2 * * * * *']) {
    assert.equal(subject.compileSchedule(subject.parseSchedule({ enabled: true, mode: 'cron', timeZone: 'UTC', expression })).expression, expression);
  }
});

test('null means no schedule and simple weekdays use ISO numbering', () => {
  assert.equal(subject.parseSchedule(null), null);
  assert.throws(() => subject.parseSchedule({ enabled:true, mode:'simple', timeZone:'UTC', simple:{ frequency:'weekly', time:'02:00', weekDays:[0] } }), invalid);
});


test('new schedule validation preserves disabled configurations and rejects malformed fields', () => {
  const disabled = { enabled: false, mode: 'cron', timeZone: 'UTC', expression: '*/2 * * * * *' };
  assert.deepEqual(subject.parseSchedule(disabled), disabled);
  for (const value of [
    { enabled: true, mode: 'cron', timeZone: 'UTC', expression: 'bad' },
    { enabled: true, mode: 'cron', timeZone: 'Mars/Olympus', expression: '* * * * *' },
    { enabled: true, mode: 'simple', timeZone: 'UTC', simple: { frequency: 'weekly', time: '02:00', weekDays: [] } },
    { enabled: true, mode: 'simple', timeZone: 'UTC', simple: { frequency: 'weekly', time: '02:00', weekDays: [1, 1] } },
    { enabled: true, mode: 'simple', timeZone: 'UTC', simple: { frequency: 'monthly', time: '02:00', monthDay: 32 } },
    { enabled: true, mode: 'simple', timeZone: 'UTC', simple: { frequency: 'daily', time: '02:00', monthDay: 1 } },
  ]) assert.throws(() => subject.parseSchedule(value), invalid);
});
