import { addDays, isDay, weekdayOf } from './time.js';

// The one way Fenix counts holidays (pure, no I/O): the working days a booking takes, and a year's balance. Public
// holidays come in as a calendar (integrations/public-holidays.js, with the person's own corrections). The rules are
// Spain's (Estatuto de los Trabajadores, art. 38): the year's allowance, pro rata in the year someone starts; days
// left at the end of a year carried over until a deadline the company sets (carryUntil); days of sick leave that fall
// on a holiday give it back (art. 38.3), and those days can be taken until 18 months after the end of their year.
// Days carried over are used before the year's own, the one that is lost first first.

/**
 * @typedef {Object} HolidaySettings
 * @property {number} daysPerYear - working days off a full year gives
 * @property {string} region - ISO 3166-2 code whose public holidays are days off, e.g. "ES-AS", or a country, "ES"
 * @property {Record<string, string>} addedDays - public holidays the calendar lacks (the town's own), day -> name
 * @property {string[]} removedDays - days the calendar has that are no public holiday here
 * @property {number[]} workdays - weekdays worked, 0 Sunday … 6 Saturday
 * @property {string | null} carryUntil - `MM-DD` of the next year by which days left over must be taken; null: lost
 * @property {number} firstYear - the first year tracked; nothing is carried into it but what `carried` says
 * @property {string} [since] - first day at the job, `YYYY-MM-DD`; that year's allowance is pro rata
 * @property {Record<string, number>} [carried] - days carried into a year, set by hand (the first year)
 * @property {Record<string, number>} [takenBefore] - days of a year taken before they were tracked in Fenix
 * @property {Record<string, number>} [extraDays] - days a year gives beyond the allowance, e.g. for public holidays
 *   worked
 * @property {string[]} [sharedWith] - Slack user IDs who may ask Fenix about these holidays (never the sick leave)
 */

/**
 * @typedef {Object} HolidayEntry
 * @property {string} id
 * @property {'vacation' | 'sick'} kind - sick: days on sick leave, which give back the holiday they fall on
 * @property {string} from - `YYYY-MM-DD`
 * @property {string} to - `YYYY-MM-DD`, the last day
 * @property {true} [half] - half a day (from and to are the same day)
 * @property {string} [note] - what the days are for, when the person says: "Andorra family trip"
 * @property {string} createdAt - ISO time
 */

/** Public holidays: day -> name. */
/** @typedef {Map<string, string>} Calendar */

/**
 * Days carried into a year that must be taken by a deadline.
 * @typedef {{ days: number, deadline: string, sick: boolean }} CarriedLot
 */

/** Longest booking, in days. */
const MAX_ENTRY_DAYS = 366;

/** A booking's note: letters, digits and plain punctuation, so it is never a mention, link or formatting. */
const NOTE = /^[\p{L}\p{N}][\p{L}\p{N} .,'()/+!-]{0,79}$/u;

/**
 * Whether text can be a booking's note.
 * @param {string} text
 */
export const isNote = (text) => NOTE.test(text);

/** An ISO 3166-2 region code ("ES-AS"), or a country code ("ES"). */
export const REGION_CODE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;

/**
 * The country of a region code: "ES" for "ES-AS".
 * @param {string} region
 */
export const countryOf = (region) => region.slice(0, 2);

/** @param {Iterable<number>} values */
const sum = (values) => [...values].reduce((n, v) => n + v, 0);

/**
 * Every day of a booking, first to last.
 * @param {{ from: string, to: string }} entry
 * @returns {string[]}
 */
function daysOf({ from, to }) {
  const days = [];
  for (let d = from; d <= to && days.length <= MAX_ENTRY_DAYS; d = addDays(d, 1)) days.push(d);
  return days;
}

/**
 * What a booking would take on each of its working days, before sick leave: 1, or 0.5 for a half day.
 * @param {HolidayEntry} entry
 * @param {Pick<HolidaySettings, 'workdays'>} settings
 * @param {Calendar} calendar
 * @returns {Map<string, number>}
 */
function workingDaysOf(entry, settings, calendar) {
  return new Map(
    daysOf(entry)
      .filter((day) => isWorkingDay(day, settings, calendar))
      .map((day) => [day, entry.half ? 0.5 : 1]),
  );
}

/**
 * Whether a day is one somebody works on: a workday of theirs and no public holiday.
 * @param {string} day
 * @param {Pick<HolidaySettings, 'workdays'>} settings
 * @param {Calendar} calendar
 */
const isWorkingDay = (day, { workdays }, calendar) => workdays.includes(weekdayOf(day)) && !calendar.has(day);

/**
 * Sick leave per day: 1, or 0.5 for a half day.
 * @param {HolidayEntry[]} entries
 * @returns {Map<string, number>}
 */
function sickLeave(entries) {
  /** @type {Map<string, number>} */
  const days = new Map();
  for (const e of entries) {
    if (e.kind !== 'sick') continue;
    for (const day of daysOf(e)) days.set(day, Math.min(1, (days.get(day) ?? 0) + (e.half ? 0.5 : 1)));
  }
  return days;
}

/**
 * What each day of a holiday takes once sick leave gives back what falls on it, and what it gave back.
 * @param {HolidayEntry} entry
 * @param {Pick<HolidaySettings, 'workdays'>} settings
 * @param {Calendar} calendar
 * @param {HolidayEntry[]} all - every entry, for the sick leave
 * @returns {{ taken: Map<string, number>, givenBack: Map<string, number> }}
 */
function holidayDays(entry, settings, calendar, all) {
  const sick = sickLeave(all);
  /** @type {Map<string, number>} */
  const taken = new Map();
  /** @type {Map<string, number>} */
  const givenBack = new Map();
  if (entry.kind !== 'vacation') return { taken, givenBack };
  for (const [day, n] of workingDaysOf(entry, settings, calendar)) {
    const back = Math.min(n, sick.get(day) ?? 0);
    if (n - back > 0) taken.set(day, n - back);
    if (back > 0) givenBack.set(day, back);
  }
  return { taken, givenBack };
}

/**
 * Days a booking takes, in all or in one year.
 * @param {HolidayEntry} entry
 * @param {Pick<HolidaySettings, 'workdays'>} settings
 * @param {Calendar} calendar
 * @param {HolidayEntry[]} [all]
 * @param {number} [year]
 */
export function daysTaken(entry, settings, calendar, all = [], year = 0) {
  const { taken } = holidayDays(entry, settings, calendar, all);
  return sum([...taken].filter(([day]) => !year || day.startsWith(`${year}-`)).map(([, n]) => n));
}

/**
 * A year's allowance: the full one, or in the year someone started the share of the year from that day on, to the
 * nearest half day.
 * @param {HolidaySettings} settings
 * @param {number} year
 * @returns {number}
 */
export function allowanceIn(settings, year) {
  if (!settings.since) return settings.daysPerYear;
  const start = Number(settings.since.slice(0, 4));
  if (year < start) return 0;
  if (year > start) return settings.daysPerYear;
  const days = daysOf({ from: settings.since, to: `${year}-12-31` }).length;
  const length = daysOf({ from: `${year}-01-01`, to: `${year}-12-31` }).length;
  return Math.round(((settings.daysPerYear * days) / length) * 2) / 2;
}

/**
 * @typedef {CarriedLot & { used: number, left: number }} UsedLot
 *
 * @typedef {Object} YearBalance
 * @property {number} year
 * @property {number} allowance - this year's own days: the allowance and the extra days
 * @property {number} extra - days given beyond the allowance
 * @property {UsedLot[]} carried - days carried in, by deadline, with what this year used of them
 * @property {number} owed - days the year before used beyond what it had, taken from this one
 * @property {number} takenBefore - days taken before they were tracked in Fenix
 * @property {number} taken - booked days up to today
 * @property {number} planned - booked days after today
 * @property {number} left - this year's own days not yet used or booked (negative: booked too many)
 * @property {number} sickDays - working days of sick leave
 * @property {CarriedLot[]} carryOn - what goes on to the next year, with its deadlines
 */

/**
 * A year's balance. Every holiday day uses the carried lot that is lost first and is still open on that day, then
 * the year's own days. What is left of the year's own days goes on to the next year: the days sick leave gave back
 * until 30 June of the year after next (art. 38.3), the rest until carryUntil (none when null). Lots whose deadline is
 * past the year's end go on as they are.
 * @param {HolidaySettings} settings
 * @param {HolidayEntry[]} entries
 * @param {Calendar} calendar - public holidays from settings.firstYear (or this year, if earlier) to this one
 * @param {number} year
 * @param {string} today - `YYYY-MM-DD`
 * @returns {YearBalance}
 */
export function yearBalance(settings, entries, calendar, year, today) {
  /** @type {Map<number, YearBalance>} */
  const known = new Map();
  /** @param {number} y @returns {YearBalance} */
  const balanceOf = (y) => {
    const done = known.get(y);
    if (done) return done;
    const before = y > settings.firstYear ? balanceOf(y - 1) : null;
    const set = settings.carried?.[String(y)];
    const normal =
      set !== undefined && settings.carryUntil
        ? [{ days: set, deadline: `${y}-${settings.carryUntil}`, sick: false }]
        : [];
    /** @type {CarriedLot[]} */
    const lots =
      set !== undefined ? [...normal, ...(before?.carryOn.filter((l) => l.sick) ?? [])] : (before?.carryOn ?? []);
    const balance = oneYear(settings, entries, calendar, y, today, lots, Math.max(0, -(before?.left ?? 0)));
    known.set(y, balance);
    return balance;
  };
  return balanceOf(year);
}

/**
 * One year's balance, given what was carried in and what the year before owes.
 * @param {HolidaySettings} settings
 * @param {HolidayEntry[]} entries
 * @param {Calendar} calendar
 * @param {number} year
 * @param {string} today
 * @param {CarriedLot[]} lots
 * @param {number} owed
 * @returns {YearBalance}
 */
function oneYear(settings, entries, calendar, year, today, lots, owed) {
  const inYear = (/** @type {string} */ day) => day.startsWith(`${year}-`);
  /** @type {Map<string, number>} */
  const days = new Map();
  let givenBack = 0;
  for (const e of entries) {
    const d = holidayDays(e, settings, calendar, entries);
    for (const [day, n] of d.taken) if (inYear(day)) days.set(day, (days.get(day) ?? 0) + n);
    for (const [day, n] of d.givenBack) if (inYear(day)) givenBack += n;
  }
  /** @type {UsedLot[]} */
  const carried = [...lots]
    .sort((a, b) => a.deadline.localeCompare(b.deadline))
    .map((l) => ({ ...l, used: 0, left: l.days }));
  let own = 0;
  for (const [day, n] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    let rest = n;
    for (const lot of carried) {
      if (rest <= 0) break;
      if (lot.left <= 0 || lot.deadline < day) continue;
      const use = Math.min(rest, lot.left);
      lot.used += use;
      lot.left -= use;
      rest -= use;
    }
    own += rest;
  }
  const takenBefore = settings.takenBefore?.[String(year)] ?? 0;
  const extra = settings.extraDays?.[String(year)] ?? 0;
  const allowance = allowanceIn(settings, year) + extra;
  const left = allowance - own - takenBefore - owed;
  const total = sum(days.values());
  const taken = sum([...days].filter(([day]) => day <= today).map(([, n]) => n));
  /** @type {CarriedLot[]} */
  const carryOn = carried
    .filter((l) => l.left > 0 && l.deadline > `${year}-12-31`)
    .map(({ days: _, used, left: rest, ...l }) => ({ ...l, days: rest }));
  if (left > 0) {
    const sickPart = Math.min(left, givenBack);
    if (sickPart > 0) carryOn.push({ days: sickPart, deadline: `${year + 2}-06-30`, sick: true });
    if (settings.carryUntil && left > sickPart) {
      carryOn.push({ days: left - sickPart, deadline: `${year + 1}-${settings.carryUntil}`, sick: false });
    }
  }
  const sickDays = sum(
    [...sickLeave(entries)].filter(([day]) => inYear(day) && isWorkingDay(day, settings, calendar)).map(([, n]) => n),
  );
  return { year, allowance, extra, carried, owed, takenBefore, taken, planned: total - taken, left, sickDays, carryOn };
}

/**
 * The years whose public holidays a year's balance needs: back to the first one tracked, since days carry over.
 * @param {Pick<HolidaySettings, 'firstYear'>} settings
 * @param {number} year
 * @returns {number[]}
 */
export function yearsFor({ firstYear }, year) {
  const years = [];
  for (let y = Math.min(firstYear, year); y <= year; y++) years.push(y);
  return years;
}

/**
 * The bookings that have a day in a year.
 * @param {HolidayEntry[]} entries
 * @param {number} year
 */
export const entriesIn = (entries, year) => entries.filter((e) => e.from <= `${year}-12-31` && e.to >= `${year}-01-01`);

/**
 * The public holidays from today on, for `days` days.
 * @param {Calendar} calendar
 * @param {string} today
 * @param {number} [days]
 * @returns {Array<[string, string]>}
 */
export const comingHolidays = (calendar, today, days = 90) =>
  [...calendar].filter(([day]) => day >= today && day <= addDays(today, days)).sort(([a], [b]) => a.localeCompare(b));

/**
 * The bookings that share a day with a new one of the same kind.
 * @param {HolidayEntry[]} entries
 * @param {Pick<HolidayEntry, 'kind' | 'from' | 'to'>} entry
 * @returns {HolidayEntry[]}
 */
export const overlapping = (entries, entry) =>
  entries.filter((e) => e.kind === entry.kind && e.from <= entry.to && entry.from <= e.to);

/**
 * Why a booking cannot be made, or null.
 * @param {Pick<HolidayEntry, 'from' | 'to' | 'half' | 'note'>} entry
 * @returns {string | null}
 */
export function invalidEntry({ from, to, half, note }) {
  if (!isDay(from) || !isDay(to)) return 'Give days like 2026-12-21 or 21.12.2026.';
  if (to < from) return 'The last day is before the first.';
  if (daysOf({ from, to }).length > MAX_ENTRY_DAYS) return `A booking can be at most ${MAX_ENTRY_DAYS} days long.`;
  if (half && from !== to) return 'Only a single day can be half a day.';
  if (note !== undefined && !isNote(note)) {
    return "A note can have letters, digits and plain punctuation (. , ' ( ) / + ! -), at most 80 characters.";
  }
  return null;
}
