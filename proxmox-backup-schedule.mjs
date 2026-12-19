import cron from 'node-cron';
import { createCronAdapter } from './proxmox-backup-cron-adapter.mjs';

const MINUTE = 60_000;
function invalid() {
  return Object.assign(new Error('Invalid schedule.'), { code: 'invalid_schedule', status: 400 });
}
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => Reflect.ownKeys(value).every(key => keys.includes(key));
const validTime = value => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
function zone(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(value)) throw invalid();
  try { new Intl.DateTimeFormat('en', { timeZone: value }); } catch { throw invalid(); }
  return value;
}

/** Validate and copy the saved schedule. Null means no automatic schedule. */
export function parseSchedule(value) {
  if (value === null) return null;
  if (!object(value) || typeof value.enabled !== 'boolean') throw invalid();
  // Narrow v1 bridge for store/workflow until the unified Task migration lands.
  if (!('mode' in value)) {
    if (!only(value, ['enabled', 'time', 'timeZone'])) throw invalid();
    if (!value.enabled && Reflect.ownKeys(value).length === 1) return { enabled: false };
    if (!validTime(value.time)) throw invalid();
    zone(value.timeZone);
    return value.enabled ? { enabled: true, time: value.time, timeZone: value.timeZone } : { enabled: false };
  }
  if (!only(value, ['enabled', 'mode', 'timeZone', 'simple', 'expression'])) throw invalid();
  const result = { enabled: value.enabled, mode: value.mode, timeZone: zone(value.timeZone) };
  if (value.mode === 'cron') {
    if ('simple' in value || typeof value.expression !== 'string' || !cron.validate(value.expression)) throw invalid();
    return { ...result, expression: value.expression };
  }
  if (value.mode !== 'simple' || 'expression' in value || !object(value.simple)) throw invalid();
  const simple = value.simple;
  if (!validTime(simple.time)) throw invalid();
  if (simple.frequency === 'daily') {
    if (!only(simple, ['frequency', 'time'])) throw invalid();
    result.simple = { frequency: 'daily', time: simple.time };
  } else if (simple.frequency === 'weekly') {
    if (!only(simple, ['frequency', 'time', 'weekDays']) || !Array.isArray(simple.weekDays)
        || !simple.weekDays.length || simple.weekDays.some(day => !Number.isInteger(day) || day < 1 || day > 7)
        || new Set(simple.weekDays).size !== simple.weekDays.length) throw invalid();
    result.simple = { frequency: 'weekly', time: simple.time, weekDays: [...simple.weekDays] };
  } else if (simple.frequency === 'monthly') {
    if (!only(simple, ['frequency', 'time', 'monthDay']) || (simple.monthDay !== 'last'
        && (!Number.isInteger(simple.monthDay) || simple.monthDay < 1 || simple.monthDay > 31))) throw invalid();
    result.simple = { frequency: 'monthly', time: simple.time, monthDay: simple.monthDay };
  } else throw invalid();
  return result;
}

/** Compile only simple settings; advanced expressions retain framework syntax. */
export function compileSchedule(value) {
  const schedule = parseSchedule(value);
  if (!schedule || (!schedule.mode && !schedule.time)) throw invalid();
  const timeZone = schedule.timeZone;
  if (schedule.mode === 'cron') return { expression: schedule.expression, timeZone };
  const simple = schedule.simple ?? { frequency: 'daily', time: schedule.time };
  const [hour, minute] = simple.time.split(':').map(Number);
  const day = simple.frequency === 'monthly' ? (simple.monthDay === 'last' ? 'L' : simple.monthDay) : '*';
  const weekDay = simple.frequency === 'weekly' ? simple.weekDays.map(value => value % 7).join(',') : '*';
  const expression = `0 ${minute} ${hour} ${day} * ${weekDay}`;
  if (!cron.validate(expression)) throw invalid();
  return { expression, timeZone };
}

function instant(value) {
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)
      || !Number.isFinite(new Date(milliseconds).getTime())) throw invalid();
  return milliseconds;
}

/** Temporary v1 API; all calendar interpretation delegates to the cron adapter. */
export function nextOccurrence(value, after) {
  const schedule = parseSchedule(value);
  if (!schedule?.enabled) return null;
  const adapter = createCronAdapter();
  try { return new Date(adapter.next(schedule, instant(after))).toISOString(); }
  finally { adapter.close(); }
}

/** Temporary legacy workflow admission window, not a second calendar engine. */
export function dueDecision({ nextRunAt, now, busy = false }) {
  if (typeof busy !== 'boolean') throw invalid();
  const current = instant(now);
  if (nextRunAt === null || nextRunAt === undefined) return 'wait';
  const scheduled = typeof nextRunAt === 'string' ? Date.parse(nextRunAt) : nextRunAt;
  const delay = current - instant(scheduled);
  if (delay < 0) return 'wait';
  if (delay >= MINUTE) return 'missed';
  return busy ? 'blocked' : 'run';
}
