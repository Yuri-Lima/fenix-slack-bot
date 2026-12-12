import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { errorText } from '../utils/helpers.js';
import { countryOf, yearsFor } from '../utils/holidays.js';
import { readJsonFile, writeJsonFile } from '../utils/json-file.js';
import { DAY_MS } from '../utils/time.js';
import { httpRequest } from './http.js';

// A country's and a region's public holidays per year, from the Nager.Date API (no key), each year saved in
// data/public-holidays/ once fetched, so an outage later changes nothing. Years from this one on are fetched again
// after REFRESH_MS, because regions publish or move days during the year before. The API is not always right (it
// had 15 August 2027 for Asturias, where the official calendar moved it to Monday the 16th), and a town's own two
// days are not in it, so each person's calendar takes their corrections (addedDays, removedDays).

const API = 'https://date.nager.at/api/v3/PublicHolidays';
const DIR = join(resolvePath(config.dataDir), 'public-holidays');
/** How long a saved year from this one on is trusted. */
const REFRESH_MS = 30 * DAY_MS;
/** How long a failed fetch is not tried again, so an outage does not slow every command down. */
const RETRY_MS = 10 * 60_000;

/** @type {Map<string, number>} country-year -> when fetching it last failed */
const failedAt = new Map();

/**
 * @typedef {{ date: string, localName: string, counties: string[] | null, types: string[] }} NagerHoliday
 * @typedef {{ fetchedAt: string, holidays: NagerHoliday[] }} SavedYear
 */

/** @type {Map<string, Promise<NagerHoliday[]>>} loads running now, so one is shared */
const loading = new Map();

/**
 * Fetch a country's public holidays in a year and save them.
 * @param {string} country
 * @param {number} year
 * @param {string} path
 * @param {Date} now
 * @returns {Promise<NagerHoliday[]>}
 */
async function fetchYear(country, year, path, now) {
  const res = await httpRequest('Nager.Date', `${API}/${year}/${country}`);
  const list = /** @type {NagerHoliday[]} */ (await res.json());
  const holidays = list
    .filter((h) => h.types?.includes('Public'))
    .map(({ date, localName, counties, types }) => ({ date, localName, counties, types }));
  writeJsonFile(path, /** @type {SavedYear} */ ({ fetchedAt: now.toISOString(), holidays }));
  return holidays;
}

/**
 * A country's public holidays in a year: saved, else fetched; a saved year that is out of date is used when the
 * API cannot be reached.
 * @param {string} country - e.g. "ES"
 * @param {number} year
 * @param {Date} now
 * @returns {Promise<NagerHoliday[]>}
 */
async function countryHolidays(country, year, now) {
  const path = join(DIR, `${country}-${year}.json`);
  const saved = /** @type {SavedYear | null} */ (readJsonFile(path, null));
  if (saved && (year < now.getUTCFullYear() || now.getTime() - Date.parse(saved.fetchedAt) < REFRESH_MS)) {
    return saved.holidays;
  }
  const key = `${country}-${year}`;
  // After a failure, not tried again for a while, with or without a saved copy
  const sinceFailure = now.getTime() - (failedAt.get(key) ?? Number.NEGATIVE_INFINITY);
  if (sinceFailure >= 0 && sinceFailure < RETRY_MS) {
    if (saved) return saved.holidays;
    throw new Error(`Could not load the public holidays of ${year} (tried again in a few minutes)`);
  }
  let load = loading.get(key);
  if (!load) {
    load = fetchYear(country, year, path, now).finally(() => loading.delete(key));
    loading.set(key, load);
  }
  try {
    return await load;
  } catch (e) {
    failedAt.set(key, now.getTime());
    if (saved) return saved.holidays;
    throw new Error(`Could not load the public holidays of ${year} (${errorText(e)})`);
  }
}

/**
 * The public holidays that are days off for someone in some years: their country's and region's, with their own
 * corrections.
 * @param {Pick<import('../utils/holidays.js').HolidaySettings, 'region' | 'addedDays' | 'removedDays'>} settings
 * @param {number[]} years
 * @param {Date} [now]
 * @returns {Promise<import('../utils/holidays.js').Calendar>}
 */
export async function holidayCalendar({ region, addedDays, removedDays }, years, now = new Date()) {
  const country = countryOf(region);
  const lists = await Promise.all(years.map((year) => countryHolidays(country, year, now)));
  /** @type {import('../utils/holidays.js').Calendar} */
  const calendar = new Map();
  for (const h of lists.flat()) if (!h.counties || h.counties.includes(region)) calendar.set(h.date, h.localName);
  for (const day of removedDays) calendar.delete(day);
  for (const [day, name] of Object.entries(addedDays)) calendar.set(day, name);
  return calendar;
}

/**
 * The public holidays a year needs: those of the years its balance carries over from, and of the next year, for
 * the coming public holidays, when it can be had.
 * @param {import('../utils/holidays.js').HolidaySettings} settings
 * @param {number} year
 * @param {Date} [now]
 * @returns {Promise<import('../utils/holidays.js').Calendar>}
 */
export async function yearCalendar(settings, year, now) {
  const [needed, next] = await Promise.all([
    holidayCalendar(settings, yearsFor(settings, year), now),
    holidayCalendar(settings, [year + 1], now).catch(() => new Map()),
  ]);
  return new Map([...needed, ...next]);
}

/**
 * Whether the API knows a region: a country it has holidays for, or a region one of them is for. True when the API
 * cannot be reached.
 * @param {string} region
 * @param {number} year
 * @param {Date} [now]
 * @returns {Promise<boolean>}
 */
export async function knownRegion(region, year, now = new Date()) {
  const list = await countryHolidays(countryOf(region), year, now).catch(() => null);
  if (!list) return true; // the API cannot be asked now; the calendar card shows what comes back later
  return list.length > 0 && (region.length === 2 || list.some((h) => h.counties?.includes(region)));
}
