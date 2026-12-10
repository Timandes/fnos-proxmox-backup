const MINUTE = 60_000;
const DAY = 86_400_000;
const formatters = new Map();
const localDays = new Map();

function invalid() {
  return Object.assign(new Error('Invalid daily schedule.'), { code: 'invalid_schedule', status: 400 });
}

function cacheSet(cache, key, value, limit) {
  if (cache.size >= limit) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

function formatter(timeZone) {
  if (formatters.has(timeZone)) return formatters.get(timeZone);
  try {
    return cacheSet(formatters, timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone, calendar: 'iso8601', numberingSystem: 'latn',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }), 32);
  } catch {
    throw invalid();
  }
}

/** Validate a daily local-time schedule. No inferred timezone or implicit enablement. */
export function parseSchedule(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.enabled !== 'boolean') throw invalid();
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => !['enabled', 'time', 'timeZone'].includes(key))) throw invalid();
  if (!value.enabled && keys.length === 1) return { enabled: false };
  if (keys.length !== 3 || typeof value.time !== 'string'
      || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.time)
      || typeof value.timeZone !== 'string'
      || !/^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/.test(value.timeZone)) throw invalid();
  formatter(value.timeZone);
  return value.enabled
    ? { enabled: true, time: value.time, timeZone: value.timeZone }
    : { enabled: false };
}

function instant(value) {
  const milliseconds = value instanceof Date ? value.getTime() : value;
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds)
      || !Number.isFinite(new Date(milliseconds).getTime())) throw invalid();
  return milliseconds;
}

function localParts(format, milliseconds) {
  const parts = {};
  for (const part of format.formatToParts(milliseconds)) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value);
  }
  return parts;
}

function dateKey(parts) {
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function utcDate(parts) {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  return date.getTime();
}

// Scan a bounded UTC envelope once per timezone/local date, then share its 1,440
// possible minute results across tasks. Choosing the minimum UTC instant makes
// an autumn overlap run once. A spring gap simply has no entry. The envelope
// also covers IANA's date-line changes and historical second-based offsets.
function occurrences(timeZone, parts) {
  const dayKey = dateKey(parts);
  const key = `${timeZone}|${dayKey}`;
  if (localDays.has(key)) return localDays.get(key);
  const result = new Map();
  const format = formatter(timeZone);
  const nominal = utcDate(parts);
  for (let sample = nominal - DAY; sample < nominal + 2 * DAY; sample += MINUTE) {
    if (!Number.isFinite(new Date(sample).getTime())) continue;
    const local = localParts(format, sample);
    if (dateKey(local) !== dayKey) continue;
    const candidate = sample - local.second * 1000;
    // Offsets with second precision require checking that rounding has not
    // crossed a timezone transition into a different local minute.
    if (local.second !== 0) {
      const rounded = localParts(format, candidate);
      if (dateKey(rounded) !== dayKey || rounded.hour !== local.hour
          || rounded.minute !== local.minute || rounded.second !== 0) continue;
    }
    const minute = local.hour * 60 + local.minute;
    if (!result.has(minute) || candidate < result.get(minute)) result.set(minute, candidate);
  }
  return cacheSet(localDays, key, result, 48);
}

/** Return the first daily occurrence strictly after a Date or epoch milliseconds. */
export function nextOccurrence(value, after) {
  const schedule = parseSchedule(value);
  if (!schedule.enabled) return null;
  const milliseconds = instant(after);
  const format = formatter(schedule.timeZone);
  let parts = localParts(format, milliseconds);
  const [hour, minute] = schedule.time.split(':').map(Number);
  // A whole local date can be skipped at the international date line. Bound
  // the search so unsupported dates or damaged inputs cannot loop forever.
  for (let days = 0; days < 8; days += 1) {
    const candidate = occurrences(schedule.timeZone, parts).get(hour * 60 + minute);
    if (candidate !== undefined && candidate > milliseconds) return new Date(candidate).toISOString();
    const followingDate = new Date(utcDate(parts) + DAY);
    if (!Number.isFinite(followingDate.getTime())) throw invalid();
    parts = { year: followingDate.getUTCFullYear(), month: followingDate.getUTCMonth() + 1,
      day: followingDate.getUTCDate() };
  }
  throw invalid();
}

/** Missed and busy occurrences are discarded by the caller, never queued. */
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
