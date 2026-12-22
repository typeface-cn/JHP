/**
 * Date and time functions (`date()`, `time()`, `strtotime()`, …).
 */

import { toNum, toStr } from '../values.js';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

function systemTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** Wall clock parts of `date` in `timeZone`, plus its UTC offset in minutes. */
export function zonedParts(date, timeZone) {
  const tz = timeZone || systemTimeZone();

  let offsetMinutes = 0;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' });
    const part = formatter.formatToParts(date).find((p) => p.type === 'timeZoneName')?.value || 'GMT+00:00';
    const match = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(part);
    if (match) {
      const sign = match[1] === '-' ? -1 : 1;
      offsetMinutes = sign * (Number(match[2]) * 60 + Number(match[3] || 0));
    }
  } catch {
    offsetMinutes = -date.getTimezoneOffset();
  }

  const shifted = new Date(date.getTime() + offsetMinutes * 60000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hours: shifted.getUTCHours(),
    minutes: shifted.getUTCMinutes(),
    seconds: shifted.getUTCSeconds(),
    ms: shifted.getUTCMilliseconds(),
    weekday: shifted.getUTCDay(),
    offsetMinutes,
    timeZone: tz,
    date: shifted,
  };
}

/**
 * Turns wall-clock parts in `timeZone` into an instant.
 *
 * `new Date(y, m, d)` can only use the *process* zone, which is not necessarily
 * `date.timezone`; this converts through the requested zone and converges in a
 * couple of iterations across DST boundaries.
 */
export function zonedTimeToDate(year, month, day, hours, minutes, seconds, timeZone) {
  const tz = timeZone || systemTimeZone();
  const wanted = Date.UTC(year, month - 1, day, hours, minutes, seconds);
  let ts = wanted;
  for (let i = 0; i < 3; i += 1) {
    const p = zonedParts(new Date(ts), tz);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hours, p.minutes, p.seconds);
    const diff = wanted - asUtc;
    if (diff === 0) break;
    ts += diff;
  }
  return new Date(ts);
}

/** Midnight (or any hour) of the day that `date` falls on, in `timeZone`. */
function dayInZone(date, timeZone, { addDays = 0, hour = 0 } = {}) {
  const p = zonedParts(date, timeZone);
  return zonedTimeToDate(p.year, p.month, p.day + addDays, hour, 0, 0, timeZone);
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isoWeek(date) {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = (target.getUTCDay() + 6) % 7;
  target.setUTCDate(target.getUTCDate() - dayNumber + 3);
  const firstThursday = new Date(Date.UTC(target.getUTCFullYear(), 0, 4));
  const firstDayNumber = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNumber + 3);
  return 1 + Math.round((target - firstThursday) / (7 * 86400000));
}

function ordinalSuffix(day) {
  if (day >= 11 && day <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][day % 10] ?? 'th';
}

function pad(value, width = 2) {
  return String(Math.abs(value)).padStart(width, '0');
}

/** PHP `date()` implementation. */
export function formatDate(format, date, timeZone) {
  const p = zonedParts(date, timeZone);
  const offset = p.offsetMinutes;
  const offsetSign = offset < 0 ? '-' : '+';
  const offsetAbs = Math.abs(offset);
  const offsetHH = pad(Math.floor(offsetAbs / 60));
  const offsetMM = pad(offsetAbs % 60);
  const startOfYear = Date.UTC(p.year, 0, 1);
  const current = Date.UTC(p.year, p.month - 1, p.day);
  const dayOfYear = Math.floor((current - startOfYear) / 86400000);

  const tzName = (() => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: p.timeZone, timeZoneName: 'short' })
        .formatToParts(date)
        .find((part) => part.type === 'timeZoneName')?.value || p.timeZone;
    } catch {
      return p.timeZone;
    }
  })();

  return String(format).replace(
    /\\.|d|D|j|l|N|S|w|z|W|F|m|M|n|t|L|o|X|x|Y|y|a|A|B|g|G|h|H|i|s|u|v|e|I|O|P|p|T|Z|c|r|U/g,
    (token) => {
      if (token.length === 2 && token[0] === '\\') return token[1];
      switch (token) {
        case 'd': return pad(p.day);
        case 'D': return DAY_NAMES[p.weekday].slice(0, 3);
        case 'j': return String(p.day);
        case 'l': return DAY_NAMES[p.weekday];
        case 'N': return String(p.weekday === 0 ? 7 : p.weekday);
        case 'S': return ordinalSuffix(p.day);
        case 'w': return String(p.weekday);
        case 'z': return String(dayOfYear);
        case 'W': return pad(isoWeek(p.date));
        case 'F': return MONTH_NAMES[p.month - 1];
        case 'm': return pad(p.month);
        case 'M': return MONTH_NAMES[p.month - 1].slice(0, 3);
        case 'n': return String(p.month);
        case 't': return String(daysInMonth(p.year, p.month));
        case 'L': return p.year % 4 === 0 && (p.year % 100 !== 0 || p.year % 400 === 0) ? '1' : '0';
        case 'o': {
          // ISO-8601 week-numbering year, which differs from `Y` in the days
          // around New Year (2027-01-01 belongs to week 53 of 2026).
          const target = new Date(Date.UTC(p.year, p.month - 1, p.day));
          const dayNumber = (target.getUTCDay() + 6) % 7;
          target.setUTCDate(target.getUTCDate() - dayNumber + 3);
          return String(target.getUTCFullYear());
        }
        case 'X': return (p.year < 0 ? '-' : '') + pad(Math.abs(p.year), 4);
        case 'x': return (p.year < 0 ? '-' : '') + (Math.abs(p.year) >= 10000 ? String(Math.abs(p.year)) : pad(Math.abs(p.year), 4));
        case 'Y': return String(p.year);
        case 'y': return pad(p.year % 100);
        case 'a': return p.hours < 12 ? 'am' : 'pm';
        case 'A': return p.hours < 12 ? 'AM' : 'PM';
        case 'B': {
          const utcSeconds = date.getUTCHours() * 3600 + date.getUTCMinutes() * 60 + date.getUTCSeconds();
          return pad(Math.floor((((utcSeconds + 3600) % 86400) / 86.4) % 1000), 3);
        }
        case 'g': return String(p.hours % 12 || 12);
        case 'G': return String(p.hours);
        case 'h': return pad(p.hours % 12 || 12);
        case 'H': return pad(p.hours);
        case 'i': return pad(p.minutes);
        case 's': return pad(p.seconds);
        case 'u': return pad(p.ms * 1000, 6);
        case 'v': return pad(p.ms, 3);
        case 'e': return p.timeZone;
        case 'I': return isDst(date, p.timeZone) ? '1' : '0';
        case 'O': return `${offsetSign}${offsetHH}${offsetMM}`;
        case 'P': return `${offsetSign}${offsetHH}:${offsetMM}`;
        case 'p': return `${offset === 0 ? 'Z' : `${offsetSign}${offsetHH}:${offsetMM}`}`;
        case 'T': return tzName;
        case 'Z': return String(offset * 60);
        case 'c': return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hours)}:${pad(p.minutes)}:${pad(p.seconds)}${offsetSign}${offsetHH}:${offsetMM}`;
        case 'r': return `${DAY_NAMES[p.weekday].slice(0, 3)}, ${pad(p.day)} ${MONTH_NAMES[p.month - 1].slice(0, 3)} ${p.year} ${pad(p.hours)}:${pad(p.minutes)}:${pad(p.seconds)} ${offsetSign}${offsetHH}${offsetMM}`;
        case 'U': return String(Math.floor(date.getTime() / 1000));
        default: return token;
      }
    },
  );
}

function isDst(date, timeZone) {
  const jan = zonedParts(new Date(Date.UTC(date.getUTCFullYear(), 0, 1)), timeZone).offsetMinutes;
  const jul = zonedParts(new Date(Date.UTC(date.getUTCFullYear(), 6, 1)), timeZone).offsetMinutes;
  const current = zonedParts(date, timeZone).offsetMinutes;
  return current > Math.min(jan, jul);
}

export function install(rt) {
  const def = (name, fn) => rt.define(name, fn);

  const tz = () => String(rt.config.get('date.timezone') || systemTimeZone());

  def('time', () => Math.floor(Date.now() / 1000));
  def('microtime', (asFloat = false) => {
    // `performance.timeOrigin + performance.now()` is the only way to get a
    // sub-millisecond epoch clock in Node; mixing `hrtime` with `Date.now`
    // gives a phase-unrelated value that is really only millisecond accurate.
    const value = (performance.timeOrigin + performance.now()) / 1000;
    return asFloat ? value : `0.${String(Math.floor((value % 1) * 1e6)).padStart(6, '0')} ${Math.floor(value)}`;
  });
  def('hrtime', (asNumber = false) => {
    const ns = process.hrtime.bigint();
    return asNumber ? Number(ns) : [Number(ns / 1000000000n), Number(ns % 1000000000n)];
  });

  def('date', (format = 'Y-m-d H:i:s', timestamp = null) => {
    const date = timestamp === null || timestamp === undefined ? new Date() : new Date(toNum(timestamp) * 1000);
    return formatDate(format, date, tz());
  });

  def('gmdate', (format = 'Y-m-d H:i:s', timestamp = null) => {
    const date = timestamp === null || timestamp === undefined ? new Date() : new Date(toNum(timestamp) * 1000);
    return formatDate(format, date, 'UTC');
  });

  def('date_default_timezone_get', () => tz());
  def('date_default_timezone_set', (zone) => {
    rt.config.set('date.timezone', String(zone));
    return true;
  });

  def('mktime', (hour = null, minute = null, second = null, month = null, day = null, year = null) => {
    // PHP builds the timestamp in `date.timezone`, not in the process zone:
    // `mktime(0,0,0,1,1,2026)` must format back as "2026-01-01 00:00:00" no
    // matter what TZ the server runs under.
    const zone = tz();
    const now = zonedParts(new Date(), zone);
    const date = zonedTimeToDate(
      year ?? now.year,
      month ?? now.month,
      day ?? now.day,
      hour ?? now.hours,
      minute ?? now.minutes,
      second ?? now.seconds,
      zone,
    );
    return Math.floor(date.getTime() / 1000);
  });

  def('gmmktime', (hour = 0, minute = 0, second = 0, month = 1, day = 1, year = 1970) =>
    Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000),
  );

  def('checkdate', (month, day, year) => {
    const m = toNum(month);
    const d = toNum(day);
    const y = toNum(year);
    if (m < 1 || m > 12 || d < 1 || y < 1 || y > 32767) return false;
    return d <= daysInMonth(y, m);
  });

  def('getdate', (timestamp = null) => {
    const date = timestamp === null ? new Date() : new Date(toNum(timestamp) * 1000);
    const p = zonedParts(date, tz());
    const startOfYear = Date.UTC(p.year, 0, 1);
    return {
      seconds: p.seconds,
      minutes: p.minutes,
      hours: p.hours,
      mday: p.day,
      wday: p.weekday,
      mon: p.month,
      year: p.year,
      yday: Math.floor((Date.UTC(p.year, p.month - 1, p.day) - startOfYear) / 86400000),
      weekday: DAY_NAMES[p.weekday],
      month: MONTH_NAMES[p.month - 1],
      0: Math.floor(date.getTime() / 1000),
    };
  });

  def('strtotime', (text, baseTimestamp = null) => {
    const raw = toStr(text).trim();
    const input = raw.toLowerCase();
    if (!input) return false;
    const zone = tz();
    const base = baseTimestamp === null ? Date.now() : toNum(baseTimestamp) * 1000;

    if (input === 'now') return Math.floor(base / 1000);
    if (/^-?\d+$/.test(input)) return parseInt(input, 10);

    const relative = parseRelative(input, base, zone);
    if (relative !== null) return Math.floor(relative / 1000);

    // `2026-01-01` means local midnight in PHP. `Date.parse` reads a date-only
    // string as *UTC* midnight (ECMA-262), which is 8 hours off east of UTC.
    const absolute = parseAbsolute(raw, zone);
    if (absolute !== null) return Math.floor(absolute / 1000);

    const parsed = Date.parse(raw);
    if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
    return false;
  });

  def('date_create', (text = 'now') => new Date(toNum(rt.functions.get('strtotime')(text)) * 1000));
  def('date_format', (date, format) => formatDate(format, date instanceof Date ? date : new Date(date), tz()));
  def('date_timestamp_get', (date) => Math.floor((date instanceof Date ? date : new Date(date)).getTime() / 1000));
}

/** `YYYY-MM-DD[ HH:MM[:SS]]`, interpreted as wall clock in `zone`. */
function parseAbsolute(text, zone) {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(String(text).trim());
  if (!m) return null;
  return zonedTimeToDate(
    Number(m[1]), Number(m[2]), Number(m[3]),
    Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0),
    zone,
  ).getTime();
}

function utcParts(date) {
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hours: date.getUTCHours(),
    minutes: date.getUTCMinutes(),
    seconds: date.getUTCSeconds(),
  };
}

/**
 * Relative expressions (`today`, `+1 day`, `+2 weeks 3 hours`) evaluated in the
 * configured time zone. The current implementation used local-time setters,
 * which silently used the process zone instead of `date.timezone`.
 */
function parseRelative(input, base, zone) {
  const text = String(input).trim().toLowerCase();
  const anchorDate = new Date(base);

  switch (text) {
    case 'now':
      return base;
    case 'today':
    case 'midnight':
      return dayInZone(anchorDate, zone).getTime();
    case 'noon':
      return dayInZone(anchorDate, zone, { hour: 12 }).getTime();
    case 'tomorrow':
      return dayInZone(anchorDate, zone, { addDays: 1 }).getTime();
    case 'yesterday':
      return dayInZone(anchorDate, zone, { addDays: -1 }).getTime();
    default:
      break;
  }

  const relative = /([+-]?\d+)\s*(second|minute|hour|day|week|month|year)s?/g;
  let matched = false;
  let anchor = null;
  let match;
  while ((match = relative.exec(text))) {
    matched = true;
    const amount = parseInt(match[1], 10);
    const p = anchor ? utcParts(anchor) : zonedParts(anchorDate, zone);
    // Normalise through UTC arithmetic so month/day overflows roll over the way
    // PHP does, then re-anchor the wall clock in `zone` at the end.
    const shifted = new Date(Date.UTC(p.year, p.month - 1, p.day, p.hours, p.minutes, p.seconds));
    switch (match[2]) {
      case 'second':
        shifted.setUTCSeconds(shifted.getUTCSeconds() + amount);
        break;
      case 'minute':
        shifted.setUTCMinutes(shifted.getUTCMinutes() + amount);
        break;
      case 'hour':
        shifted.setUTCHours(shifted.getUTCHours() + amount);
        break;
      case 'day':
        shifted.setUTCDate(shifted.getUTCDate() + amount);
        break;
      case 'week':
        shifted.setUTCDate(shifted.getUTCDate() + amount * 7);
        break;
      case 'month':
        shifted.setUTCMonth(shifted.getUTCMonth() + amount);
        break;
      case 'year':
        shifted.setUTCFullYear(shifted.getUTCFullYear() + amount);
        break;
      default:
        break;
    }
    anchor = shifted;
  }

  if (!matched) return null;
  const q = utcParts(anchor);
  return zonedTimeToDate(q.year, q.month, q.day, q.hours, q.minutes, q.seconds, zone).getTime();
}
