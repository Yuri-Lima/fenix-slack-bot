import { yearCalendar } from '../integrations/public-holidays.js';
import { errorText } from '../utils/helpers.js';
import { firstNotice, holidayPeople, holidaysOf } from '../utils/holiday-store.js';
import { yearBalance } from '../utils/holidays.js';
import { isOwner } from '../utils/input-guard.js';
import { addDays, dayKeyLabel, HOUR_MS, localDay } from '../utils/time.js';
import { daysText } from '../views/holiday-builder.js';

// The one place Fenix reminds people of their holidays, by DM, each reminder once: carried-over days a month and a
// week before they are lost, days of the year not yet booked in October and December, and from November the town's
// own public holidays of next year, which every town sets itself. Owners only, from the first year they track.

/**
 * The reminders due for someone today, each with the key it is sent once under.
 * @param {import('../utils/holiday-store.js').HolidayPerson} person
 * @param {import('../utils/holidays.js').Calendar} calendar - from yearCalendar() for this year
 * @param {string} today - `YYYY-MM-DD`
 * @returns {Array<{ key: string, text: string }>}
 */
export function dueReminders(person, calendar, today) {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (year < person.settings.firstYear) return [];
  const b = yearBalance(person.settings, person.entries, calendar, year, today);
  /** @type {Array<{ key: string, text: string }>} */
  const due = [];
  for (const lot of b.carried) {
    if (lot.left <= 0 || today > lot.deadline || lot.deadline > `${year}-12-31`) continue;
    const soon = today >= addDays(lot.deadline, -7) ? 7 : today >= addDays(lot.deadline, -30) ? 30 : 0;
    if (!soon) continue;
    due.push({
      key: `carry${soon}:${lot.deadline}`,
      text: `:hourglass_flowing_sand: ${daysText(lot.left)} carried over are lost after ${dayKeyLabel(lot.deadline)}. Book them with \`holiday …\`.`,
    });
  }
  if (month >= 10 && b.left > 0) {
    const carry = person.settings.carryUntil
      ? `What is left can be taken until ${dayKeyLabel(`${year + 1}-${person.settings.carryUntil}`, { year: true })}.`
      : 'What is left is lost at the end of the year.';
    due.push({
      key: `left:${year}:${month >= 12 ? 12 : 10}`,
      text: `:palm_tree: ${daysText(b.left)} of your ${year} holidays are not booked yet. ${carry}`,
    });
  }
  if (month >= 11 && !Object.keys(person.settings.addedDays).some((day) => day.startsWith(`${year + 1}-`))) {
    due.push({
      key: `town:${year + 1}`,
      text:
        `:spiral_calendar_pad: Your town's own public holidays for ${year + 1} are not in Fenix yet. Once they are ` +
        `published, add them with \`holidays add <day> <name>\`, and check the rest with \`holidays calendar ${year + 1}\`.`,
    });
  }
  return due;
}

/**
 * Send the reminders that are due now and then every hour.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ error: (message: string) => void }} logger
 * @returns {NodeJS.Timeout}
 */
export function startHolidayReminders(client, logger) {
  const run = async () => {
    const today = localDay(new Date());
    for (const userId of holidayPeople().filter(isOwner)) {
      try {
        const person = holidaysOf(userId);
        if (!person) continue;
        const calendar = await yearCalendar(person.settings, Number(today.slice(0, 4)));
        for (const { key, text } of dueReminders(person, calendar, today)) {
          if (firstNotice(userId, key)) await client.chat.postMessage({ channel: userId, text });
        }
      } catch (e) {
        logger.error(`Holiday reminders for ${userId} failed: ${errorText(e)}`);
      }
    }
  };
  void run();
  return setInterval(() => void run(), HOUR_MS).unref();
}
