import { config } from '../config.js';

// The one way Fenix reads and writes times: the unit constants, Unix seconds, UTC day and month keys, and the times
// shown to people and parsed from them in config.timeZone (or a person's own Slack time zone). Formatters are
// built once per option set, because building an Intl formatter costs far more than using one.

/** Seconds in a day. */
export const DAY_SEC = 86_400;
/** Milliseconds in an hour. */
export const HOUR_MS = 3_600_000;
/** Milliseconds in a day. */
export const DAY_MS = DAY_SEC * 1000;

/** Now, in whole Unix seconds. */
export const nowSec = () => Math.floor(Date.now() / 1000);

/**
 * `2026-11-18` for a date, in UTC: the key of billed days and stored dates.
 * @param {Date} date
 * @returns {string}
 */
export const utcDay = (date) => date.toISOString().slice(0, 10);

/**
 * `2026-11` for a date, in UTC: the key of the monthly usage files.
 * @param {Date} date
 * @returns {string}
 */
export const monthKey = (date) => date.toISOString().slice(0, 7);

/**
 * The UTC midnight that starts a date's day.
 * @param {Date} date
 * @returns {Date}
 */
export const utcMidnight = (date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

/**
 * The first moment (UTC) of a date's month, or of the month `offsetMonths` before or after it.
 * @param {Date} date
 * @param {number} [offsetMonths] - e.g. -1 for last month, 1 for next month
 * @returns {Date}
 */
export const monthStart = (date, offsetMonths = 0) =>
  new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offsetMonths, 1));

/** @type {Map<string, Intl.DateTimeFormat>} */
const formatters = new Map();

/**
 * A cached formatter for a locale and options (the time zone is part of the options).
 * @param {string} locale
 * @param {Intl.DateTimeFormatOptions} options
 * @returns {Intl.DateTimeFormat}
 */
function formatter(locale, options) {
  const key = `${locale} ${JSON.stringify(options)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, f);
  }
  return f;
}

/**
 * `2026-11-18` for a date, in config.timeZone: the day daily budgets and report days use.
 * @param {Date} date
 * @returns {string}
 */
export const localDay = (date) => formatter('en-CA', { timeZone: config.timeZone }).format(date);

/**
 * Offset of the configured time zone from UTC at a moment, in milliseconds.
 * @param {number} ms
 * @returns {number}
 */
function zoneOffsetMs(ms) {
  const parts = Object.fromEntries(
    formatter('en-US', {
      timeZone: config.timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(new Date(ms))
      .map((p) => [p.type, p.value]),
  );
  const wall = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return wall - Math.floor(ms / 1000) * 1000;
}

/**
 * Unix seconds for a time someone gave. With `Z` or an offset it is taken as is; without one
 * (e.g. "2026-11-16 11:10") it is read in the configured time zone, the one Fenix shows times in.
 * @param {string} text - "YYYY-MM-DD HH:MM[:SS]", optionally with "T" and "Z" / "+01:00"
 * @returns {number | null} null when the text is not such a time
 */
export function parseLocalTime(text) {
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d?):(\d\d)(?::(\d\d))?(?:\.\d+)?\s*(Z|[+-]\d\d:\d\d)?$/i.exec(text.trim());
  if (!m) return null;
  const [, y, mo, d, h, mi, sec = '0', zone] = m;
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +sec);
  if (Number.isNaN(wall)) return null;
  if (zone) {
    const offset =
      zone.toUpperCase() === 'Z' ? 0 : (zone[0] === '-' ? -1 : 1) * (+zone.slice(1, 3) * 60 + +zone.slice(4, 6));
    return Math.floor((wall - offset * 60_000) / 1000);
  }
  // Two passes so a time just after a daylight-saving switch gets the right offset
  const guess = wall - zoneOffsetMs(wall);
  return Math.floor((wall - zoneOffsetMs(guess)) / 1000);
}

/**
 * "Mon 16 Nov" (or "Mon 16 Nov 2026") in the configured time zone, or in `timeZone`.
 * @param {number} sec
 * @param {{ year?: boolean, timeZone?: string }} [options]
 * @returns {string}
 */
export function dayLabel(sec, { year = false, timeZone = config.timeZone } = {}) {
  return formatter('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(year && { year: 'numeric' }),
    timeZone,
  }).format(new Date(sec * 1000));
}

/**
 * HH:MM (or HH:MM:SS) in the configured time zone (the one the alerts are shown in), or in `timeZone`.
 * @param {number} sec
 * @param {{ seconds?: boolean, timeZone?: string }} [options]
 * @returns {string}
 */
export function clock(sec, { seconds = false, timeZone = config.timeZone } = {}) {
  return formatter('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    ...(seconds && { second: '2-digit' }),
    timeZone,
  }).format(new Date(sec * 1000));
}

/**
 * A moment in the configured time zone: "Sun 27 Dec 21:00 (Europe/Berlin)".
 * @param {Date} date
 * @returns {string}
 */
export function timeLabel(date) {
  const sec = Math.floor(date.getTime() / 1000);
  return `${dayLabel(sec)} ${clock(sec)} (${config.timeZone})`;
}

/**
 * When something ends, in the configured time zone: "Tue 24 Nov 18:00 (Europe/Berlin)", or
 * "the end of Mon 23 Nov (Europe/Berlin)" for midnight.
 * @param {Date} end
 * @returns {string}
 */
export function endLabel(end) {
  const sec = Math.floor(end.getTime() / 1000);
  return clock(sec) === '00:00' ? `the end of ${dayLabel(sec - 1)} (${config.timeZone})` : timeLabel(end);
}

/**
 * A calendar date without a weekday, in UTC: "1 December" (`month: 'long'`) or "30 Nov" (`month: 'short'`).
 * @param {Date} date
 * @param {{ month?: 'short' | 'long' }} [options]
 * @returns {string}
 */
export function dateLabel(date, { month = 'short' } = {}) {
  return formatter('en-GB', { day: 'numeric', month, timeZone: 'UTC' }).format(date);
}

/** A calendar day as `YYYY-MM-DD`, with no time or zone: what holidays and other whole days are stored as. */
const DAY_KEY = /^(\d{4})-(\d\d)-(\d\d)$/;

/**
 * Whether text is a real day `YYYY-MM-DD` (not 2026-02-30).
 * @param {string} day
 * @returns {boolean}
 */
export const isDay = (day) => DAY_KEY.test(day) && utcDay(new Date(`${day}T00:00:00Z`)) === day;

/**
 * The day `n` days after (or before) a day.
 * @param {string} day - `YYYY-MM-DD`
 * @param {number} n
 * @returns {string}
 */
export const addDays = (day, n) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS));

/**
 * The weekday of a day: 0 Sunday … 6 Saturday.
 * @param {string} day - `YYYY-MM-DD`
 * @returns {number}
 */
export const weekdayOf = (day) => new Date(`${day}T00:00:00Z`).getUTCDay();

/**
 * "Mon 21 Dec" (or "Mon 21 Dec 2026") for a day.
 * @param {string} day - `YYYY-MM-DD`
 * @param {{ year?: boolean }} [options]
 * @returns {string}
 */
export const dayKeyLabel = (day, { year = false } = {}) =>
  formatter('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(year && { year: 'numeric' }),
    timeZone: 'UTC',
  }).format(new Date(`${day}T00:00:00Z`));

/**
 * A day as people write it: `2026-12-24`, `24.12.2026`, `24.12.26`, `24.12.` or `24.12` (the next 24 December, unless that
 * was at most a month ago: someone who writes "24.12." on 7 January means the one just past).
 * @param {string} text
 * @param {string} today - `YYYY-MM-DD`, in config.timeZone
 * @param {{ past?: boolean }} [options] - past: a day without a year is the last one that was not more than a month
 *   ahead (sick leave is noted afterwards)
 * @returns {string | null}
 */
export function parseDay(text, today, { past = false } = {}) {
  const t = text.trim();
  if (DAY_KEY.test(t)) return isDay(t) ? t : null;
  const m = /^(\d{1,2})\.(\d{1,2})(?:\.(\d{2}|\d{4})?)?$/.exec(t);
  if (!m) return null;
  const pad = (/** @type {string} */ n) => n.padStart(2, '0');
  const on = (/** @type {number} */ year) => `${year}-${pad(m[2])}-${pad(m[1])}`;
  const thisYear = Number(today.slice(0, 4));
  let day;
  if (m[3]) day = on(m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]));
  else {
    const monthAgo = addDays(today, -31);
    const lastYear = on(thisYear - 1);
    day = on(thisYear);
    if (past) {
      if (day > addDays(today, 31)) day = lastYear;
    } else if (isDay(lastYear) && lastYear >= monthAgo) day = lastYear;
    else if (day < monthAgo) day = on(thisYear + 1);
  }
  return isDay(day) ? day : null;
}
