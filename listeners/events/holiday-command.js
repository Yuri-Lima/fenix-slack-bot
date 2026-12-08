import { holidayCalendar, knownRegion, yearCalendar } from '../../integrations/public-holidays.js';
import { errorText } from '../../utils/helpers.js';
import { addEntry, correctCalendar, holidaysOf, saveSettings, shareHolidays } from '../../utils/holiday-store.js';
import { isNote, REGION_CODE } from '../../utils/holidays.js';
import { isAllowed } from '../../utils/input-guard.js';
import { escapeSlack, resolveUserName, userIdIn } from '../../utils/slack.js';
import { localDay, parseDay } from '../../utils/time.js';
import { bookingText, calendarCard, cardYears, holidayCard } from '../views/holiday-builder.js';
import { commandText } from './command-text.js';

// Owner commands for tracking one's own holidays, run in code (no AI tokens):
//   holidays [2027]                                   this year's balance and bookings, and next year's when booked
//   holiday 21.12. - 31.12. | holiday 24.12. half     book days off, with an optional note after the days:
//   holiday 28.12. - 5.1. Andorra family trip
//   sick 2.3. - 4.3.                                  days of sick leave, which give the holiday back
//   holidays calendar [2027]                          the year's public holidays
//   holidays add 16.8.2027 Asunción | holidays remove 15.8.2027   correct the calendar (the town's days, moves)
//   holidays share @Dennes | holidays unshare @Dennes   let someone ask Fenix about them (never the sick leave)
//   holidays settings 28 days ES-AS [carry 31.03. | carry none] [since 1.3.2026] [from 2027] [carried 5 [in 2027]]
//                     [taken 20 [in 2026]] [extra 2 [in 2026]] [workdays mon-fri]
// The answer always goes to the owner's DM with Fenix, since it is theirs alone. A message that only starts like a
// command ("holiday season is coming") goes to the agent.

/** Longer text is a message for the agent, and the patterns below stay fast. */
const MAX_COMMAND_CHARS = 200;
const SHOW = /^(?:holidays|vacaciones)(?:\s+(20\d\d|2100))?$/i;
const CALENDAR = /^(?:holidays|vacaciones)\s+(?:calendar|calendario|festivos)(?:\s+(20\d\d|2100))?$/i;
const CORRECT = /^(?:holidays|vacaciones)\s+(?:(add)\s+(\S+)\s+(\S.*)|(remove)\s+(\S+))$/i;
const SETTINGS = /^(?:holidays|vacaciones)\s+settings?(?:\s+(.+))?$/i;
const SHARE = /^(?:holidays|vacaciones)\s+(share|unshare)\s+(\S+)$/i;
/** The kind, the days (one, or two with what is between them), "half", and a note. */
const BOOK =
  /^(holiday|vacaciones|sick|baja)\s+(\S+(?:\s*[–—]\s*\S+|\s+(?:-|to|al|hasta)\s+\S+)?)(?:\s+(half|medio))?(?:\s+(\S.*))?$/i;
/** Between the first and last day: "to", "–", "al", "hasta", or "-" between spaces or after "21.12." / "21.12.2026". */
const UNTIL = /\s*(?:–|—|\bto\b|\bal\b|\bhasta\b)\s*|\s+-\s+|(?<=\.(?:\d{2}|\d{4})?)-(?=\d)/;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
/** Letters, digits and plain punctuation, so a name is never a mention, link or formatting. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .,'()-]{0,59}$/u;
/** Words a settings command starts with; anything else after "holidays settings" is a sentence. */
const SETTING_START = /^(\d|[a-z]{2}(-|$)|carry|since|from|carried|taken|extra|workdays)/i;

const HOLIDAY_HELP =
  'Try `holidays`, `holiday 21.12. - 31.12.` (a note after the days is optional: `holiday 28.12. - 5.1. Family trip`), ' +
  '`holiday 24.12. half`, `sick 2.3. - 4.3.`, `holidays calendar`, ' +
  '`holidays add 1.6.2027 Fiesta local`, `holidays remove 15.8.2027`, `holidays share @Dennes` or `holidays settings 28 days ES-AS` (with ' +
  '`carry 31.03.` or `carry none`, `since 1.3.2026`, `from 2027`, `carried 5`, `taken 20`, `extra 2` for public\n' +
  'holidays you worked, `workdays mon-fri`).';

/**
 * @typedef {{ action: 'show', year?: number } | { action: 'calendar', year?: number }
 *   | { action: 'correct', day: string, name: string | null }
 *   | { action: 'share', readerId: string, shared: boolean }
 *   | { action: 'settings', changes?: Partial<import('../../utils/holidays.js').HolidaySettings> }
 *   | { action: 'book', kind: 'vacation' | 'sick', from: string, to: string, half?: true, note?: string }
 *   | { action: 'invalid', error: string }} HolidayCommand
 */

/**
 * Weekdays as people write them: "mon-fri", "mon,tue,thu".
 * @param {string} text
 * @returns {number[] | null}
 */
function parseWeekdays(text) {
  const range = /^([a-z]{3})-([a-z]{3})$/.exec(text);
  if (range) {
    const [a, b] = [WEEKDAYS.indexOf(range[1]), WEEKDAYS.indexOf(range[2])];
    if (a < 0 || b < a) return null;
    return Array.from({ length: b - a + 1 }, (_, i) => a + i);
  }
  const days = text.split(',').map((d) => WEEKDAYS.indexOf(d));
  return days.every((d) => d >= 0) ? [...new Set(days)].sort() : null;
}

/** A number of days as written: "28", "22.5", "22,5". @param {string} word */
const daysNumber = (word) => (/^\d{1,3}([.,]5)?$/.test(word) ? Number(word.replace(',', '.')) : null);

/**
 * The settings in `holidays settings …`.
 * @param {string} text
 * @param {string} today
 * @returns {{ changes: Partial<import('../../utils/holidays.js').HolidaySettings> } | { error: string }}
 */
function parseSettings(text, today) {
  /** @type {Partial<import('../../utils/holidays.js').HolidaySettings>} */
  const changes = {};
  const words = text.split(/\s+/);
  /** "in 2027" after a number, or this year. @param {number} i */
  const yearAfter = (i) =>
    /^(?:in|for)$/i.test(words[i] ?? '') && /^20\d\d$/.test(words[i + 1] ?? '') ? words[i + 1] : null;
  for (let i = 0; i < words.length; i++) {
    const word = words[i].toLowerCase();
    const next = (words[i + 1] ?? '').toLowerCase();
    const day = parseDay(next, today);
    const amount = daysNumber(next);
    if (
      daysNumber(word) !== null &&
      /^(days?|d[ií]as?)$/.test(next) &&
      /** @type {number} */ (daysNumber(word)) <= 366
    ) {
      changes.daysPerYear = /** @type {number} */ (daysNumber(word));
      i++;
    } else if (REGION_CODE.test(words[i].toUpperCase())) {
      changes.region = words[i].toUpperCase();
    } else if (word === 'carry' && /^(none|no)$/.test(next)) {
      changes.carryUntil = null;
      i++;
    } else if (word === 'carry' && day) {
      changes.carryUntil = day.slice(5);
      i++;
    } else if (word === 'since' && day) {
      changes.since = day;
      i++;
    } else if (word === 'from' && /^20\d\d$/.test(next)) {
      changes.firstYear = Number(next);
      i++;
    } else if ((word === 'carried' || word === 'taken' || word === 'extra') && amount !== null) {
      const year = yearAfter(i + 2);
      const key = word === 'carried' ? 'carried' : word === 'taken' ? 'takenBefore' : 'extraDays';
      changes[key] = { [year ?? today.slice(0, 4)]: amount };
      i += year ? 3 : 1;
    } else if (word === 'workdays' && parseWeekdays(next)) {
      changes.workdays = /** @type {number[]} */ (parseWeekdays(next));
      i++;
    } else {
      return { error: `I did not understand "${words[i]}". ${HOLIDAY_HELP}` };
    }
  }
  return { changes };
}

/**
 * The command when the text is one, else null.
 * @param {string} text - Message text with Fenix's mention removed
 * @param {string} today - `YYYY-MM-DD`
 * @returns {HolidayCommand | null}
 */
export function parseHolidayCommand(text, today) {
  const t = commandText(text);
  if (t.length > MAX_COMMAND_CHARS) return null;
  const year = (/** @type {string | undefined} */ y) => (y ? { year: Number(y) } : {});
  const show = SHOW.exec(t);
  if (show) return { action: 'show', ...year(show[1]) };
  const calendar = CALENDAR.exec(t);
  if (calendar) return { action: 'calendar', ...year(calendar[1]) };
  const correct = CORRECT.exec(t);
  if (correct) {
    const day = parseDay(correct[2] ?? correct[5], today);
    const name = correct[1] ? correct[3].trim() : null;
    if (!day || (name !== null && !NAME.test(name))) return null;
    return { action: 'correct', day, name };
  }
  const share = SHARE.exec(t);
  if (share) {
    const readerId = userIdIn(share[2]);
    return readerId ? { action: 'share', readerId, shared: share[1].toLowerCase() === 'share' } : null;
  }
  const settings = SETTINGS.exec(t);
  if (settings) {
    if (!settings[1]) return { action: 'settings' };
    if (!SETTING_START.test(settings[1])) return null;
    const parsed = parseSettings(settings[1], today);
    return 'error' in parsed
      ? { action: 'invalid', error: parsed.error }
      : { action: 'settings', changes: parsed.changes };
  }
  const book = BOOK.exec(t);
  if (!book) return null;
  const [, word, days, half, note] = book;
  const [first, last, ...more] = days.split(UNTIL);
  if (more.length || /\s/.test(first) || /\s/.test(last ?? '')) return null;
  const kind = /^(sick|baja)$/i.test(word) ? 'sick' : 'vacation';
  const from = parseDay(first, today, { past: kind === 'sick' });
  const to = last ? from && parseDay(last, from) : from;
  // "holiday season is coming" and "holiday 24.12. is that a public holiday?" are sentences for the agent
  if (!from || !to || (note && !isNote(note))) return null;
  return {
    action: 'book',
    kind,
    from,
    to,
    ...(half && { half: /** @type {const} */ (true) }),
    ...(note && { note }),
  };
}

/**
 * The settings in words, and what to set next when something is missing.
 * @param {import('../../utils/holidays.js').HolidaySettings} s
 * @param {number} thisYear
 * @param {string[]} sharedNames - the names of the people they share their holidays with
 */
function settingsText(s, thisYear, sharedNames) {
  const days = s.workdays.map((d) => ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d]).join(', ');
  const carry = s.carryUntil
    ? `days left at the end of a year can be taken until ${s.carryUntil.split('-').reverse().join('.')}. of the next`
    : 'days left at the end of a year are lost (except those sick leave gave back)';
  const set = (/** @type {Record<string, number> | undefined} */ by, /** @type {string} */ what) =>
    Object.entries(by ?? {}).map(([y, n]) => `${what} ${y}: ${n} days.`);
  const fresh = s.firstYear === thisYear && s.takenBefore?.[String(thisYear)] === undefined;
  return [
    `:gear: ${s.daysPerYear} working days a year · public holidays of ${s.region} · you work ${days} · ${carry}.`,
    `Tracked from ${s.firstYear}.${s.since ? ` Started on ${s.since}.` : ''}`,
    ...set(s.carried, 'Carried into'),
    ...set(s.takenBefore, 'Taken before Fenix in'),
    ...set(s.extraDays, 'Extra days in'),
    sharedNames.length
      ? `Shared with ${sharedNames.map(escapeSlack).join(', ')}: they can ask Fenix about them, never your sick leave.`
      : '',
    fresh
      ? `:point_right: If you already took holidays in ${thisYear}, say how many: \`holidays settings taken 20\`. ` +
        `Or start with next year: \`holidays settings from ${thisYear + 1} carried 5\`.`
      : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Run a holiday command and answer in the owner's DM.
 * @param {object} args
 * @param {import('@slack/web-api').WebClient} args.client
 * @param {string} args.userId
 * @param {HolidayCommand} args.command
 * @param {{ channel: string, threadTs?: string } | null} args.dm - where to answer when the command came in a DM
 * @param {(text: string) => Promise<unknown>} args.reply - answers privately where it came from
 * @param {Date} [args.now]
 * @returns {Promise<void>}
 */
export async function handleHolidayCommand({ client, userId, command, dm, reply, now = new Date() }) {
  const today = localDay(now);
  const thisYear = Number(today.slice(0, 4));
  /** @param {{ text: string, blocks?: any[] }} message */
  const answer = async (message) => {
    await client.chat.postMessage({
      channel: dm?.channel ?? userId,
      ...(dm?.threadTs && { thread_ts: dm.threadTs }),
      unfurl_links: false,
      ...message,
    });
    if (!dm) await reply('I sent it to you in a DM.');
  };
  if (command.action === 'invalid') return answer({ text: command.error });
  try {
    if (command.action === 'settings') {
      const region = command.changes?.region;
      if (region && !(await knownRegion(region, thisYear, now))) {
        return answer({
          text: `${region} is not a region with public holidays I know. Use its ISO code, e.g. ES-AS for Asturias.`,
        });
      }
      const saved = command.changes ? saveSettings(userId, command.changes, now) : holidaysOf(userId);
      if (!saved) return answer({ text: `You have not set up your holidays yet. ${HOLIDAY_HELP}` });
      if ('error' in saved) return answer({ text: saved.error });
      const names = await Promise.all((saved.settings.sharedWith ?? []).map((id) => resolveUserName(client, id)));
      return answer({ text: settingsText(saved.settings, thisYear, names) });
    }
    const person = holidaysOf(userId);
    if (!person) return answer({ text: `Set up your holidays first. ${HOLIDAY_HELP}` });
    if (command.action === 'share') {
      const { readerId, shared } = command;
      if (readerId === userId) return answer({ text: 'Those are your own holidays; you see them with `holidays`.' });
      shareHolidays(userId, readerId, shared);
      const name = escapeSlack(await resolveUserName(client, readerId));
      if (!shared) return answer({ text: `:lock: ${name} can no longer ask Fenix about your holidays.` });
      return answer({
        text:
          `:handshake: ${name} can now ask Fenix, in a DM with it, about your holidays: days left, taken and planned, ` +
          'and your days off with their notes. Never your sick leave, and nothing can be booked or deleted. ' +
          `Stop it with \`holidays unshare\` and their mention.${
            isAllowed(readerId) ? '' : `\n:warning: ${name} may not ask Fenix yet: add them to allowedUserIds.`
          }`,
      });
    }
    if (command.action === 'correct') {
      correctCalendar(userId, command.day, command.name);
      const year = Number(command.day.slice(0, 4));
      const after = /** @type {import('../../utils/holiday-store.js').HolidayPerson} */ (holidaysOf(userId));
      return answer(calendarCard(await holidayCalendar(after.settings, [year], now), after.settings, year));
    }
    if (command.action === 'calendar') {
      const year = command.year ?? thisYear;
      return answer(calendarCard(await holidayCalendar(person.settings, [year], now), person.settings, year));
    }
    if (command.action === 'show') {
      const years = cardYears(person.entries, today, { year: command.year });
      return answer(holidayCard(person, await yearCalendar(person.settings, Math.max(...years), now), years, today));
    }
    const booked = addEntry(userId, command, now);
    if ('error' in booked) return answer({ text: `:warning: ${booked.error}` });
    const after = /** @type {import('../../utils/holiday-store.js').HolidayPerson} */ (holidaysOf(userId));
    const years = cardYears(after.entries, today, { entry: booked.entry });
    const what = command.kind === 'sick' ? 'Sick leave noted' : 'Booked';
    const done = `:white_check_mark: ${what}: ${bookingText(booked.entry)}.`;
    return answer(holidayCard(after, await yearCalendar(after.settings, Math.max(...years), now), years, today, done));
  } catch (e) {
    return answer({ text: `:warning: ${errorText(e)}. Try again in a moment.` });
  }
}
