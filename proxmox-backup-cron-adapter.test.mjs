import test from 'node:test';
import assert from 'node:assert/strict';
const subject = await import('./proxmox-backup-cron-adapter.mjs').catch(() => ({}));
const cronSchedule = (expression, timeZone = 'UTC') => ({ enabled: true, mode: 'cron', expression, timeZone });

test('short_month_skips_31st', () => {
  assert.equal(typeof subject.createCronAdapter, 'function');
  const adapter = subject.createCronAdapter();
  try {
    assert.equal(new Date(adapter.next(cronSchedule('0 0 2 31 * *'), Date.parse('2030-01-31T02:00:00Z'))).toISOString(), '2030-03-31T02:00:00.000Z');
  } finally { adapter.close(); }
});

test('dst_gap_skipped_and_fold_deduped', () => {
  assert.equal(typeof subject.createCronAdapter, 'function');
  const adapter = subject.createCronAdapter();
  try {
    assert.equal(new Date(adapter.next(cronSchedule('0 30 2 * * *', 'Europe/Berlin'), Date.parse('2030-03-30T01:30:00Z'))).toISOString(), '2030-04-01T00:30:00.000Z');
    const schedule = cronSchedule('0 * 2 * * *', 'Europe/Berlin');
    assert.equal(new Date(adapter.next(schedule, Date.parse('2030-10-27T00:59:00Z'))).toISOString(), '2030-10-28T01:00:00.000Z');
    assert.equal(new Date(adapter.next(schedule, Date.parse('2030-10-27T01:15:00Z'))).toISOString(), '2030-10-28T01:00:00.000Z');
  } finally { adapter.close(); }
});

test('interval_at_manual_request_is_actual_enclosing_interval', () => {
  assert.equal(typeof subject.createCronAdapter, 'function');
  const adapter = subject.createCronAdapter();
  try {
    assert.deepEqual(adapter.interval(cronSchedule('0 0 1,3 * * *'), Date.parse('2030-01-01T02:00:00Z')), {
      previousMs: Date.parse('2030-01-01T01:00:00Z'), nextMs: Date.parse('2030-01-01T03:00:00Z'), intervalMs: 7200000,
    });
    assert.deepEqual(adapter.interval(cronSchedule('0 0 2 * * *', 'Europe/Berlin'), Date.parse('2030-03-31T12:00:00Z')), {
      previousMs: Date.parse('2030-03-30T01:00:00Z'), nextMs: Date.parse('2030-04-01T00:00:00Z'), intervalMs: 169200000,
    });
  } finally { adapter.close(); }
});

test('fold_queries_preserve_first_seconds_and_half_hour_occurrences', () => {
  assert.equal(typeof subject.createCronAdapter, 'function');
  const adapter = subject.createCronAdapter();
  try {
    const schedule = cronSchedule('* * 2 * * *', 'Europe/Berlin');
    assert.equal(adapter.next(schedule, Date.parse('2030-10-26T23:59:59Z')), Date.parse('2030-10-27T00:00:00Z'));
    assert.equal(adapter.next(schedule, Date.parse('2030-10-27T00:15:00Z')), Date.parse('2030-10-27T00:15:01Z'));
    assert.deepEqual(adapter.interval(schedule, Date.parse('2030-10-27T01:15:00Z')), {
      previousMs: Date.parse('2030-10-27T00:59:59Z'), nextMs: Date.parse('2030-10-28T01:00:00Z'), intervalMs: 86401000,
    });
    assert.equal(adapter.next(cronSchedule('0 45 1 * * *', 'Australia/Lord_Howe'), Date.parse('2030-04-06T15:00:00Z')), Date.parse('2030-04-07T15:15:00Z'));
  } finally { adapter.close(); }
});

test('real_runner_dispatches_first_fold_once_and_close_stops_registration', async t => {
  assert.equal(typeof subject.createCronAdapter, 'function');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2030-10-26T23:59:59Z') });
  const adapter = subject.createCronAdapter();
  const occurrences = [];
  try {
    const handle = adapter.register(cronSchedule('0 * 2 * * *', 'Europe/Berlin'), occurrence => { occurrences.push(occurrence); });
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(occurrences.length, 1);
    assert.deepEqual(occurrences[0], {
      scheduledAt: '2030-10-27T00:00:00.000Z', triggeredAt: '2030-10-27T00:00:00.000Z',
      nextScheduledAt: '2030-10-27T00:01:00.000Z', localKey: '2030-10-27T02:00:00.000',
      triggerKey: 'Europe/Berlin|2030-10-27T02:00:00.000',
    });
    for (let minute = 1; minute < 60; minute += 1) {
      t.mock.timers.tick(60000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.equal(occurrences.length, 60);
    t.mock.timers.tick(3600000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(occurrences.length, 60);
    handle.stop();
    t.mock.timers.tick(60000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(occurrences.length, 60);
    handle.destroy();
    adapter.register(cronSchedule('* * * * * *'), occurrence => { occurrences.push(occurrence); });
    adapter.close();
    t.mock.timers.tick(1000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    assert.equal(occurrences.length, 60);
  } finally { adapter.close(); t.mock.timers.reset(); }
});

test('unavailable_rules_and_invalid_engine_contract_fail_explicitly', async () => {
  const { default: cron } = await import('node-cron');
  const baseline = cron.getTasks().size;
  const adapter = subject.createCronAdapter();
  try {
    const schedule = cronSchedule('0 0 0 * * *');
    assert.throws(() => adapter.next(schedule, 8640000000000000), { code: 'schedule_unavailable' });
    assert.equal(schedule.enabled, true);
    assert.equal(cron.getTasks().size, baseline);
    assert.equal(adapter.next(null, Date.now()), null);
    assert.equal(adapter.next({ enabled: false }, Date.now()), null);
    assert.throws(() => adapter.next(cronSchedule('* * * * *'), NaN), { code: 'schedule_unavailable' });
  } finally { adapter.close(); }
  assert.throws(() => adapter.next(cronSchedule('* * * * *'), Date.now()), { code: 'schedule_unavailable' });
  const broken = subject.createCronAdapter({ cron: { createTask: () => ({ destroy() {} }) } });
  assert.throws(() => broken.next(cronSchedule('* * * * *'), Date.now()), { code: 'schedule_unavailable' });
  broken.close();
});

test('registration has no random delay or framework overlap gate and tolerates lateness for executor deadline',()=>{
  let options;
  const adapter=subject.createCronAdapter({cron:{createTask(expression,callback,value){options=value;return {
    timeMatcher:{getNextMatch:date=>new Date(date.getTime()+1000)},start(){},stop(){},destroy(){},
  };}}});
  adapter.register(cronSchedule('* * * * * *'),()=>{});
  assert.equal(options.maxRandomDelay,0);
  assert.equal(options.noOverlap,false);
  assert.equal(options.missedExecutionTolerance,Number.MAX_SAFE_INTEGER);
  adapter.close();
});
