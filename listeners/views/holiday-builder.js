import { comingHolidays, daysTaken, entriesIn, yearBalance } from '../../utils/holidays.js';
import { escapeSlack } from '../../utils/slack.js';
import { dayKeyLabel } from '../../utils/time.js';
import { context, section, sectionChunks } from './blocks.js';

// What Fenix shows about someone's holidays: a year's balance with its bookings, each with a Delete button, and the
// public holidays of a year with the person's corrections.

/** @typedef {import('@slack/types').KnownBlock} Block */
/** @typedef {import('../../utils/holidays.js').HolidayEntry} HolidayEntry */
/** @typedef {import('../../utils/holidays.js').Calendar} Calendar */

export const HOLIDAY_DELETE_ACTION = 'holiday_delete';

/** Bookings listed in one card; Slack allows 50 blocks in a message. */
const MAX_LISTED = 35;

/**
 * "1 day", "0.5 days", "8 days".
 * @param {number} n
 */
export const daysText = (n) => `${Math.round(n * 100) / 100} ${n === 1 ? 'day' : 'days'}`;

/**
 * A booking's days: "Mon 21 Dec – Thu, 31 Dec 2026", "Thu, 24 Dec 2026 (half day)".
 * @param {Pick<HolidayEntry, 'from' | 'to' | 'half'>} entry
 */
export function rangeText({ from, to, half }) {
  if (from === to) return `${dayKeyLabel(from, { year: true })}${half ? ' (half day)' : ''}`;
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return `${dayKeyLabel(from, { year: !sameYear })} – ${dayKeyLabel(to, { year: true })}`;
}

/**
 * A booking's days and its note: "Mon 28 Dec – Tue, 5 Jan 2027 · Andorra family trip".
 * @param {Pick<HolidayEntry, 'from' | 'to' | 'half' | 'note'>} entry
 */
export const bookingText = (entry) => `${rangeText(entry)}${entry.note ? ` · ${escapeSlack(entry.note)}` : ''}`;

/**
 * A booking in a line: its days, its note and what it takes (in the year shown, when it runs into another one).
 * @param {HolidayEntry} e
 * @param {import('../../utils/holiday-store.js').HolidayPerson} person
 * @param {Calendar} calendar
 * @param {number} year
 */
export function entryText(e, { settings, entries }, calendar, year) {
  if (e.kind === 'sick') return `${bookingText(e)} · sick leave`;
  const all = daysTaken(e, settings, calendar, entries);
  const here = daysTaken(e, settings, calendar, entries, year);
  return `${bookingText(e)} · ${daysText(all)}${here !== all ? ` (${daysText(here)} in ${year})` : ''}`;
}

/**
 * A year's balance in a few lines.
 * @param {import('../../utils/holidays.js').YearBalance} b
 * @param {string} today
 */
export function balanceText(b, today) {
  const lines = [
    `*${daysText(b.left)}* left of ${daysText(b.allowance)}${b.extra ? ` (${daysText(b.extra)} extra)` : ''}${b.left < 0 ? ' :warning: booked more than you have' : ''}`,
    `Taken ${daysText(b.taken)}${b.takenBefore ? ` (and ${daysText(b.takenBefore)} before Fenix)` : ''} · planned ${daysText(b.planned)}${b.sickDays ? ` · sick leave ${daysText(b.sickDays)}` : ''}`,
  ];
  if (b.owed) lines.push(`${daysText(b.owed)} booked beyond ${b.year - 1}'s days, taken from these`);
  for (const lot of b.carried) {
    const by = dayKeyLabel(lot.deadline, { year: true });
    const why = lot.sick ? ' given back by sick leave (art. 38.3)' : '';
    const state = !lot.left
      ? 'all used'
      : lot.deadline >= today
        ? `*${daysText(lot.left)} still to take by ${by}*`
        : `${daysText(lot.left)} lost on ${by}`;
    lines.push(`Carried over${why}: ${daysText(lot.days)}, ${state}`);
  }
  return lines.join('\n');
}

/**
 * The next public holidays in a line, or ''.
 * @param {Calendar} calendar
 * @param {string} today
 */
export const comingText = (calendar, today) =>
  comingHolidays(calendar, today)
    .slice(0, 3)
    .map(([day, name]) => `${dayKeyLabel(day)} ${escapeSlack(name)}`)
    .join(' · ');

/**
 * Someone's holidays in a year: the balance, the bookings with Delete buttons, and the next public holidays.
 * @param {import('../../utils/holiday-store.js').HolidayPerson} person
 * @param {Calendar} calendar - from yearCalendar()
 * @param {number} year
 * @param {string} today - `YYYY-MM-DD`
 * @param {string} [note] - what was just done, shown first
 * @returns {{ text: string, blocks: Block[] }}
 */
export function holidayCard(person, calendar, year, today, note) {
  const balance = yearBalance(person.settings, person.entries, calendar, year, today);
  const inYear = entriesIn(person.entries, year);
  const listed = inYear.slice(-MAX_LISTED);
  const next = comingText(calendar, today);
  return {
    text: `Holidays ${year}: ${daysText(balance.left)} left`,
    blocks: [
      ...(note ? [section(note)] : []),
      section(`:palm_tree: *Holidays ${year}* · ${person.settings.region}\n${balanceText(balance, today)}`),
      ...listed.map(
        (e) =>
          /** @type {Block} */ ({
            ...section(
              `${e.kind === 'sick' ? ':face_with_thermometer:' : e.to < today ? ':white_check_mark:' : ':airplane:'} ${entryText(e, person, calendar, year)}`,
            ),
            accessory: {
              type: 'button',
              action_id: HOLIDAY_DELETE_ACTION,
              value: e.id,
              text: { type: 'plain_text', text: 'Delete' },
            },
          }),
      ),
      ...(inYear.length > listed.length ? [context(`Only the last ${MAX_LISTED} bookings are listed.`)] : []),
      ...(!inYear.length
        ? [
            context(
              `Nothing booked in ${year}. Book with \`holiday 21.12. - 31.12. Family trip\` (the note is optional).`,
            ),
          ]
        : []),
      ...(next ? [context(`Next public holidays: ${next}`)] : []),
    ],
  };
}

/**
 * A year's public holidays for someone, their corrections marked, to check against the official calendar.
 * @param {Calendar} calendar
 * @param {Pick<import('../../utils/holidays.js').HolidaySettings, 'region' | 'addedDays' | 'removedDays'>} settings
 * @param {number} year
 * @returns {{ text: string, blocks: Block[] }}
 */
export function calendarCard(calendar, { region, addedDays, removedDays }, year) {
  const inYear = (/** @type {string} */ day) => day.startsWith(`${year}-`);
  const lines = [...calendar]
    .filter(([day]) => inYear(day))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, name]) => `${dayKeyLabel(day)} · ${escapeSlack(name)}${addedDays[day] ? ' _(added by you)_' : ''}`);
  const removed = removedDays.filter(inYear).map((day) => `~${dayKeyLabel(day)}~ _(no holiday here, removed by you)_`);
  const added = Object.keys(addedDays).filter(inYear).length;
  return {
    text: `Public holidays ${year} (${region})`,
    blocks: [
      ...sectionChunks(
        `:spiral_calendar_pad: *Public holidays ${year}* · ${region}\n${[...lines, ...removed].join('\n')}`,
      ),
      context(
        `Check them against your region's official calendar. ${added ? '' : `Your town's own days are not in it yet: `}` +
          'add a day with `holidays add 1.6.' +
          `${year} Fiesta local\`, take one away with \`holidays remove 15.8.${year}\`.`,
      ),
    ],
  };
}
