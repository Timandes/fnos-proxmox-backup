import defaultCron from 'node-cron';
import { compileSchedule } from './proxmox-backup-schedule.mjs';

function schedulingError(message, cause) {
  return Object.assign(new Error(message, { cause }), { code: 'schedule_unavailable' });
}
function instant(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(new Date(value).getTime())) {
    throw schedulingError('Invalid scheduling instant.');
  }
  return value;
}

// Interpret only offset transitions here: cron owns every expression candidate.
// The framework can choose either fold instance depending on the query instant.
function foldNormalizer(timeZone) {
  const format = new Intl.DateTimeFormat('en-GB', { timeZone, calendar: 'iso8601',
    numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  function local(ms) {
    const p = Object.fromEntries(format.formatToParts(ms).filter(p => p.type !== 'literal').map(p => [p.type, Number(p.value)]));
    const date = new Date(0);
    date.setUTCFullYear(p.year, p.month - 1, p.day);
    date.setUTCHours(p.hour, p.minute, p.second, 0);
    return date.getTime();
  }
  const offset = ms => local(ms) - Math.floor(ms / 1000) * 1000;
  return ms => {
    const before = ms - 48 * 3600000;
    const oldOffset = offset(before);
    const currentOffset = offset(ms);
    const change = oldOffset - currentOffset;
    const firstMs = ms - change;
    if (change <= 0 || local(firstMs) !== local(ms)) return { firstMs: ms };
    // Locate the offset transition by seconds, then jump over the repeated
    // interval rather than visiting thousands of second-level cron candidates.
    let lower = Math.floor(before / 1000);
    let upper = Math.floor(ms / 1000);
    while (upper - lower > 1) {
      const middle = Math.floor((lower + upper) / 2);
      if (offset(middle * 1000) === currentOffset) upper = middle;
      else lower = middle;
    }
    return { firstMs, foldEndMs: upper * 1000 + change };
  };
}

/** node-cron 4.6.0 is the only expression matcher and candidate generator. */
export function createCronAdapter({ cron = defaultCron } = {}) {
  const registrations = new Set();
  let closed = false;
  function open() { if (closed) throw schedulingError('Cron adapter is closed.'); }
  function matcherTask(schedule, callback = () => {}) {
    open();
    const { expression, timeZone } = compileSchedule(schedule);
    const task = cron.createTask(expression, callback, { timezone: timeZone, maxRandomDelay: 0, noOverlap: false,
      missedExecutionTolerance: Number.MAX_SAFE_INTEGER });
    if (typeof task?.timeMatcher?.getNextMatch !== 'function' || typeof task.start !== 'function'
        || typeof task.stop !== 'function' || typeof task.destroy !== 'function') {
      task?.destroy?.();
      throw schedulingError('Unsupported node-cron 4.6.0 internal interface.');
    }
    // Exact-version internal dependency: runner and arbitrary-date queries both
    // call this matcher. Preserve its candidate generation, normalize only folds.
    const frameworkNext = task.timeMatcher.getNextMatch.bind(task.timeMatcher);
    const normalize = foldNormalizer(timeZone);
    task.timeMatcher.getNextMatch = date => {
      const afterMs = instant(date.getTime());
      let cursor = afterMs;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const candidate = frameworkNext(new Date(cursor)).getTime();
        if (!Number.isFinite(candidate) || candidate <= cursor) throw schedulingError('Cron matcher did not advance.');
        const { firstMs, foldEndMs } = normalize(candidate);
        if (firstMs > afterMs) return new Date(firstMs);
        if (!foldEndMs || foldEndMs <= cursor) throw schedulingError('Cron fold normalization did not advance.');
        cursor = foldEndMs - 1000;
      }
      throw schedulingError('Cannot resolve a future cron occurrence.');
    };
    return task;
  }
  function nextWith(task, afterMs) {
    instant(afterMs);
    let value;
    try { value = task.timeMatcher.getNextMatch(new Date(afterMs)).getTime(); }
    catch (cause) { throw schedulingError('No future cron occurrence is available.', cause); }
    if (!Number.isFinite(value) || value <= afterMs) throw schedulingError('Cron matcher did not advance.');
    return value;
  }
  function next(schedule, afterMs) {
    open();
    instant(afterMs);
    if (!schedule?.enabled) return null;
    const task = matcherTask(schedule);
    try { return nextWith(task, afterMs); } finally { task.destroy(); }
  }
  function interval(schedule, atMs) {
    open();
    instant(atMs);
    const task = matcherTask(schedule);
    try {
      const nextMs = nextWith(task, atMs);
      let upper = Math.floor(atMs / 1000);
      let step = 1;
      let lower = upper - step;
      while (nextWith(task, lower * 1000) > atMs) {
        step *= 2;
        lower = upper - step;
        if (lower * 1000 < -8640000000000000) throw schedulingError('No previous cron occurrence is available.');
      }
      // Invert the monotonic next(t) <= at predicate on whole-second instants.
      while (upper - lower > 1) {
        const middle = Math.floor((lower + upper) / 2);
        if (nextWith(task, middle * 1000) <= atMs) lower = middle;
        else upper = middle;
      }
      const previousMs = nextWith(task, lower * 1000);
      return { previousMs, nextMs, intervalMs: nextMs - previousMs };
    } finally { task.destroy(); }
  }
  function register(schedule, onOccurrence) {
    open();
    if (typeof onOccurrence !== 'function') throw new TypeError('onOccurrence must be a function.');
    if (!schedule?.enabled) return { stop() {}, destroy() {} };
    const task = matcherTask(schedule, context => {
      const scheduledMs = context.date.getTime();
      const scheduledAt = new Date(scheduledMs).toISOString();
      const localKey = context.dateLocalIso.replace(/(?:Z|[+-]\d\d:\d\d)$/, '');
      onOccurrence({ scheduledAt, triggeredAt: context.triggeredAt.toISOString(),
        nextScheduledAt: new Date(nextWith(task, scheduledMs)).toISOString(), localKey,
        triggerKey: `${schedule.timeZone}|${localKey}` });
    });
    const handle = { stop() { task.stop(); }, destroy() { task.destroy(); registrations.delete(handle); } };
    registrations.add(handle);
    try { task.start(); } catch (cause) { handle.destroy(); throw schedulingError('Cannot start cron registration.', cause); }
    return handle;
  }
  return { next, interval, register, close() {
    for (const handle of registrations) handle.destroy();
    closed = true;
  } };
}
