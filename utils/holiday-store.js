import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { invalidEntry, overlapping } from './holidays.js';
import { jsonStore } from './json-file.js';
import { randomToken } from './random-token.js';
import { localDay } from './time.js';

// The one home of the holidays people track with Fenix: data/holidays.json (0600), per Slack user their settings,
// their bookings (holidays and sick days) and the reminders already sent. Counting is utils/holidays.js, public
// holidays integrations/public-holidays.js.

/**
 * @typedef {Object} HolidayPerson
 * @property {import('./holidays.js').HolidaySettings} settings
 * @property {import('./holidays.js').HolidayEntry[]} entries - oldest first
 * @property {Record<string, string>} notices - reminder key -> ISO time it was sent
 */

/** Most bookings one person keeps. */
const MAX_ENTRIES = 1000;

const store = jsonStore(
  join(resolvePath(config.dataDir), 'holidays.json'),
  () => /** @type {Record<string, HolidayPerson>} */ ({}),
  { mode: 0o600 },
);

/**
 * Someone's holidays, or null before they set them up.
 * @param {string} userId
 * @returns {HolidayPerson | null}
 */
export const holidaysOf = (userId) => store.get()[userId] ?? null;

/**
 * Everyone who tracks holidays.
 * @returns {string[]}
 */
export const holidayPeople = () => Object.keys(store.get());

/**
 * Change someone's settings, setting them up on first use (Monday to Friday, carried days until 31 March, tracked
 * from this year).
 * @param {string} userId
 * @param {Partial<import('./holidays.js').HolidaySettings>} changes
 * @param {Date} [now]
 * @returns {HolidayPerson | { error: string }}
 */
export function saveSettings(userId, changes, now = new Date()) {
  const known = holidaysOf(userId);
  const settings = {
    workdays: [1, 2, 3, 4, 5],
    carryUntil: '03-31',
    addedDays: {},
    removedDays: [],
    firstYear: Number(localDay(now).slice(0, 4)),
    ...known?.settings,
    ...changes,
    ...(changes.carried && { carried: { ...known?.settings.carried, ...changes.carried } }),
    ...(changes.takenBefore && { takenBefore: { ...known?.settings.takenBefore, ...changes.takenBefore } }),
    ...(changes.extraDays && { extraDays: { ...known?.settings.extraDays, ...changes.extraDays } }),
  };
  if (!settings.daysPerYear || !settings.region) {
    return { error: 'Say how many days a year you get and your region, e.g. `holidays settings 28 days ES-AS`.' };
  }
  const person = { entries: [], notices: {}, ...known, settings: /** @type {any} */ (settings) };
  store.set({ ...store.get(), [userId]: person });
  return person;
}

/**
 * Correct someone's calendar: make a day a public holiday (a name), or not one (null). Taking away a day they added
 * removes it; any other day is marked as no public holiday here.
 * @param {string} userId
 * @param {string} day - `YYYY-MM-DD`
 * @param {string | null} name
 * @returns {boolean} false when they have not set up their holidays
 */
export function correctCalendar(userId, day, name) {
  const person = holidaysOf(userId);
  if (!person) return false;
  const { [day]: added, ...addedDays } = person.settings.addedDays;
  const removedDays = person.settings.removedDays.filter((d) => d !== day);
  if (name) addedDays[day] = name;
  else if (!added) removedDays.push(day);
  const settings = { ...person.settings, addedDays, removedDays: removedDays.sort() };
  store.set({ ...store.get(), [userId]: { ...person, settings } });
  return true;
}

/**
 * Book days off (a holiday) or record sick days.
 * @param {string} userId
 * @param {Pick<import('./holidays.js').HolidayEntry, 'kind' | 'from' | 'to' | 'half' | 'note'>} booking
 * @param {Date} [now]
 * @returns {{ entry: import('./holidays.js').HolidayEntry } | { error: string }}
 */
export function addEntry(userId, booking, now = new Date()) {
  const person = holidaysOf(userId);
  if (!person) return { error: 'Set up your holidays first, e.g. `holidays settings 28 days ES-AS`.' };
  const invalid = invalidEntry(booking);
  if (invalid) return { error: invalid };
  const clash = overlapping(person.entries, booking)[0];
  if (clash) {
    return {
      error: `That overlaps the ${clash.kind === 'sick' ? 'sick days' : 'holiday'} from ${clash.from} to ${clash.to}.`,
    };
  }
  if (person.entries.length >= MAX_ENTRIES) return { error: `You have ${MAX_ENTRIES} bookings already.` };
  /** @type {import('./holidays.js').HolidayEntry} */
  const entry = {
    id: randomToken(9),
    kind: booking.kind,
    from: booking.from,
    to: booking.to,
    ...(booking.half && { half: true }),
    ...(booking.note && { note: booking.note }),
    createdAt: now.toISOString(),
  };
  const entries = [...person.entries, entry].sort((a, b) => a.from.localeCompare(b.from));
  store.set({ ...store.get(), [userId]: { ...person, entries } });
  return { entry };
}

/**
 * Delete one of someone's bookings.
 * @param {string} userId
 * @param {string} id
 * @returns {import('./holidays.js').HolidayEntry | null} the booking, or null when they have none with this ID
 */
export function removeEntry(userId, id) {
  const person = holidaysOf(userId);
  const entry = person?.entries.find((e) => e.id === id);
  if (!person || !entry) return null;
  store.set({ ...store.get(), [userId]: { ...person, entries: person.entries.filter((e) => e !== entry) } });
  return entry;
}

/**
 * Let someone ask Fenix about a person's holidays (their balance and days off, never their sick leave), or stop it.
 * @param {string} userId - whose holidays
 * @param {string} readerId
 * @param {boolean} shared
 * @returns {HolidayPerson | null} null when they have not set up their holidays
 */
export function shareHolidays(userId, readerId, shared) {
  const person = holidaysOf(userId);
  if (!person) return null;
  const others = (person.settings.sharedWith ?? []).filter((id) => id !== readerId);
  const sharedWith = shared ? [...others, readerId] : others;
  const after = { ...person, settings: { ...person.settings, sharedWith } };
  store.set({ ...store.get(), [userId]: after });
  return after;
}

/**
 * The people who share their holidays with someone.
 * @param {string} readerId
 * @returns {string[]} user IDs
 */
export const sharingWith = (readerId) =>
  holidayPeople().filter((id) => holidaysOf(id)?.settings.sharedWith?.includes(readerId));

/**
 * Note a reminder as sent; false when it was sent before.
 * @param {string} userId
 * @param {string} key
 * @param {Date} [now]
 * @returns {boolean}
 */
export function firstNotice(userId, key, now = new Date()) {
  const person = holidaysOf(userId);
  if (!person || person.notices[key]) return false;
  store.set({ ...store.get(), [userId]: { ...person, notices: { ...person.notices, [key]: now.toISOString() } } });
  return true;
}
