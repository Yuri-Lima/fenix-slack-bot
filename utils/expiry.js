import { config } from '../config.js';
import { DAY_MS, endLabel, HOUR_MS, localDay, parseLocalTime, utcDay } from './time.js';

// The one way Fenix handles things that end: dropping expired entries from a collection, and the `until` end
// that budget limits and excluded servers carry. An `until` is stored as an ISO instant; a day ("2026-11-30",
// as people write it in fenix.config.json) means through the end of that day in config.timeZone.

/**
 * Delete the entries that have expired, in place.
 * @template K, V
 * @param {Map<K, V> | Record<string, V>} entries
 * @param {(value: V) => boolean} isExpired
 * @param {(value: V) => void} [onDrop] - cleanup for a dropped entry (delete its file, release its upload)
 * @returns {boolean} whether anything was dropped
 */
export function dropExpired(entries, isExpired, onDrop) {
  let dropped = false;
  /** @param {V} value @param {() => void} remove */
  const visit = (value, remove) => {
    if (!isExpired(value)) return;
    remove();
    onDrop?.(value);
    dropped = true;
  };
  if (entries instanceof Map) for (const [key, value] of [...entries]) visit(value, () => entries.delete(key));
  else for (const [key, value] of Object.entries(entries)) visit(value, () => delete entries[key]);
  return dropped;
}

const DAY = /^(\d{4})-(\d\d)-(\d\d)$/;
const DURATION = /^(\d{1,3})\s*(h|d|w|mo)$/;
/** @type {Record<string, number>} */
const UNIT_MS = { h: HOUR_MS, d: DAY_MS, w: 7 * DAY_MS };
const END_OF_MONTH = /^(?:the\s+)?(?:end\s+of\s+(?:the\s+|this\s+)?month|this\s+month)$/;

/**
 * The end of a day "YYYY-MM-DD" in config.timeZone: the first moment of the next day there.
 * @param {string} day
 * @returns {Date | null} null when it is not a real day
 */
function endOfDay(day) {
  const m = DAY.exec(day);
  if (!m) return null;
  const start = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (utcDay(start) !== day) return null; // e.g. 2026-02-30
  const sec = parseLocalTime(`${utcDay(new Date(start.getTime() + DAY_MS))} 00:00`);
  return sec === null ? null : new Date(sec * 1000);
}

/**
 * When an `until` ends.
 * @param {string | null | undefined} until - an ISO instant, or a day (through its end in config.timeZone)
 * @returns {Date | null} null when there is none (it lasts until removed)
 */
export function untilEnd(until) {
  if (!until) return null;
  return DAY.test(until) ? endOfDay(until) : new Date(until);
}

/**
 * Whether an entry with an `until` still applies at `now`.
 * @param {{ until?: string | null } | null | undefined} entry
 * @param {Date} [now]
 * @returns {boolean}
 */
export function isActive(entry, now = new Date()) {
  if (!entry) return false;
  const end = untilEnd(entry.until);
  return !end || end > now;
}

/** The forms parseEnd() accepts, for error replies and tool descriptions. */
export const END_FORMS = `a day like "2026-11-30", a time like "2026-11-30 18:00" (${config.timeZone}), "end of month", or a duration like "4h", "1d", "2w" or "1mo"`;

/**
 * When something someone set should end, from what they wrote: a day (through its end), a time, "end of
 * month" (the end of this month's last day), or a duration from now. All in config.timeZone.
 * @param {string} text
 * @param {Date} [now]
 * @returns {{ until: Date } | { error: string }}
 */
export function parseEnd(text, now = new Date()) {
  const t = text.trim().toLowerCase();
  let end = null;
  const duration = DURATION.exec(t);
  if (duration && +duration[1] >= 1) {
    end = new Date(now);
    if (duration[2] === 'mo') end.setUTCMonth(end.getUTCMonth() + +duration[1]);
    else end.setTime(now.getTime() + +duration[1] * UNIT_MS[duration[2]]);
  } else if (END_OF_MONTH.test(t)) {
    const [y, m] = localDay(now).split('-').map(Number);
    end = endOfDay(utcDay(new Date(Date.UTC(y, m, 0))));
  } else if (DAY.test(t)) {
    end = endOfDay(t);
  } else {
    const sec = parseLocalTime(t);
    end = sec === null ? null : new Date(sec * 1000);
  }
  if (!end) return { error: `"${text}" is not ${END_FORMS}.` };
  if (end <= now) return { error: `${endLabel(end)} has already passed.` };
  return { until: end };
}
