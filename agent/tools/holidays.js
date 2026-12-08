import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { yearCalendar } from '../../integrations/public-holidays.js';
import { balanceText, bookingText, cardYears, daysText, entryText } from '../../listeners/views/holiday-builder.js';
import { textResult, toolError } from '../../utils/helpers.js';
import { addEntry, holidaysOf, removeEntry, sharingWith } from '../../utils/holiday-store.js';
import { comingHolidays, daysTaken, entriesIn, invalidEntry, overlapping, yearBalance } from '../../utils/holidays.js';
import { resolveUserName } from '../../utils/slack.js';
import { dayKeyLabel, localDay } from '../../utils/time.js';
import { confirmed } from './confirmed.js';

// The holiday tracker for the agent: an owner's own holidays, in their DM with Fenix only, since bookings and sick
// leave are nobody else's business. Reading answers at once; booking and deleting wait for their Confirm click. The
// same store and counting as the `holidays` commands. Someone an owner shared their holidays with (`holidays share`)
// reads them with `shared_holidays`, in their own DM with Fenix: never the sick leave, and nothing to change.

const SETUP = 'Holidays are not set up. Tell them to send `holidays settings 28 days ES-AS` (their days and region).';
const DAY = z.string().regex(/^\d{4}-\d\d-\d\d$/);

/**
 * The holiday tools of one agent run, for the person it works for; none outside their DM with Fenix.
 * @param {import('./confirmed.js').ConfirmDeps} deps
 * @param {(userId: string) => boolean} may
 * @returns {import('./confirmed.js').AgentTool[]}
 */
export function createHolidayTools(deps, may) {
  if (!deps.channelId.startsWith('D')) return [];

  const read = tool(
    'holidays',
    "The person's own holidays: days left in a year, taken and planned, days carried over and until when, their " +
      'bookings, and the public holidays of the coming weeks. Use it for any question about their holidays or days off.',
    { year: z.number().int().min(2000).max(2100).optional().describe('Default: this year.') },
    async ({ year }) => {
      try {
        const person = holidaysOf(deps.userId);
        if (!person) return textResult(SETUP, true);
        const today = localDay(new Date());
        const y = year ?? Number(today.slice(0, 4));
        const calendar = await yearCalendar(person.settings, y);
        const balance = yearBalance(person.settings, person.entries, calendar, y, today);
        const bookings = entriesIn(person.entries, y).map((e) => `- ${entryText(e, person, calendar, y)}`);
        const coming = comingHolidays(calendar, today).map(([day, name]) => `- ${dayKeyLabel(day)}: ${name}`);
        return textResult(
          [
            `Holidays ${y} (${person.settings.region}), today ${today}:`,
            balanceText(balance, today),
            bookings.length ? `Bookings:\n${bookings.join('\n')}` : 'No bookings.',
            coming.length ? `Public holidays in the next 90 days:\n${coming.join('\n')}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (e) {
        return toolError('Could not read the holidays', e);
      }
    },
  );

  const book = tool(
    'holiday_book',
    'Book days off for the person, note days of sick leave (they give back the holiday they fall on), or delete a ' +
      'booking. Dates are YYYY-MM-DD; work out "next Friday" or "the week after Easter" from the date the message was ' +
      'sent, and use the holidays tool first when it helps.',
    {
      action: z.enum(['add', 'delete']),
      kind: z.enum(['vacation', 'sick']).optional().describe('Default vacation; for delete, which booking'),
      from: DAY.describe('First day; for delete, the first day of the booking to delete'),
      to: DAY.optional().describe('add only: last day; default the first'),
      half: z.boolean().optional().describe('add only: half a day (one day only)'),
      note: z
        .string()
        .max(80)
        .optional()
        .describe('add only: what the days are for, in their words ("Andorra family trip"); only when they give one'),
    },
    async (/** @type {any} */ { action, kind = 'vacation', from, to = from, half, note, entryId }) => {
      try {
        if (action === 'delete') {
          const removed = removeEntry(deps.userId, entryId);
          return removed ? textResult(`Deleted: ${bookingText(removed)}.`) : textResult('That booking is gone.', true);
        }
        const booked = addEntry(deps.userId, { kind, from, to, ...(half && { half: true }), ...(note && { note }) });
        return 'error' in booked
          ? textResult(booked.error, true)
          : textResult(`${kind === 'sick' ? 'Sick leave noted' : 'Booked'}: ${bookingText(booked.entry)}.`);
      } catch (e) {
        return toolError('Could not change the holidays', e);
      }
    },
  );

  return [
    read,
    confirmed(
      book,
      async (args) => {
        const person = holidaysOf(deps.userId);
        if (!person) return { error: SETUP };
        const { action, kind = 'vacation', from, to = from, half, note } = args;
        if (action === 'delete') {
          const found = person.entries.find((e) => e.from === from && e.kind === kind);
          if (!found) return { error: `No ${kind === 'sick' ? 'sick leave' : 'holiday'} starts on ${from}.` };
          const what = `*Delete* ${kind === 'sick' ? 'the sick leave' : 'the holiday'} ${bookingText(found)}`;
          return { what, args: { ...args, entryId: found.id } };
        }
        const entry = {
          id: '',
          kind,
          from,
          to,
          ...(half && { half: /** @type {const} */ (true) }),
          ...(note && { note }),
          createdAt: '',
        };
        const invalid = invalidEntry(entry);
        if (invalid) return { error: invalid };
        const clash = overlapping(person.entries, entry)[0];
        if (clash) return { error: `That overlaps the booking ${bookingText(clash)}.` };
        if (kind === 'sick') return { what: `*Note sick leave* ${bookingText(entry)}` };
        const year = Number(from.slice(0, 4));
        const calendar = await yearCalendar(person.settings, year);
        const days = daysTaken(entry, person.settings, calendar, person.entries);
        const after = yearBalance(person.settings, [...person.entries, entry], calendar, year, localDay(new Date()));
        return {
          what: `*Book a holiday* ${bookingText(entry)} · ${daysText(days)} · ${daysText(after.left)} left in ${year} after it`,
        };
      },
      deps,
      may,
    ),
  ];
}

/**
 * The holidays owners shared with the person an agent run works for, read only and in their DM with Fenix only. Sick
 * leave never shows: not as bookings, not in the balance. Who shared is checked again on every call.
 * @param {import('./confirmed.js').ConfirmDeps} deps
 * @param {(userId: string) => boolean} isOwner - only owners track holidays; a sharer who no longer is shares nothing
 * @returns {import('./confirmed.js').AgentTool[]}
 */
export function createSharedHolidayTools(deps, isOwner) {
  const sharers = () => sharingWith(deps.userId).filter(isOwner);
  if (!deps.channelId.startsWith('D') || !sharers().length) return [];
  return [
    tool(
      'shared_holidays',
      'The holidays of a colleague who shared them with the person you are helping: days left, taken and planned, ' +
        'and their days off with notes. Sick leave is never included; say so if asked. Use it for questions like ' +
        '"when is Yuri off next?" or "how many holidays does Yuri have left?".',
      {
        person: z
          .string()
          .max(100)
          .optional()
          .describe("The colleague's name or Slack user ID; leave out when only one shared"),
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe('Default: this year, and the next when days are booked in it'),
      },
      async ({ person, year }) => {
        try {
          const ids = sharers();
          const names = await Promise.all(ids.map((id) => resolveUserName(deps.client, id)));
          const wanted = person?.trim().toLowerCase();
          const found = ids.filter(
            (id, i) => !wanted || id.toLowerCase() === wanted || names[i].toLowerCase().includes(wanted),
          );
          if (found.length !== 1) {
            const who = names.join(', ') || 'nobody';
            return textResult(
              `${found.length ? 'Ask which colleague they mean.' : 'That colleague has not shared their holidays.'} ` +
                `Shared with them: ${who}.`,
              !found.length,
            );
          }
          const name = names[ids.indexOf(found[0])];
          const sharer = /** @type {import('../../utils/holiday-store.js').HolidayPerson} */ (holidaysOf(found[0]));
          const daysOff = sharer.entries.filter((e) => e.kind === 'vacation');
          const today = localDay(new Date());
          const years = cardYears(daysOff, today, { year });
          const calendar = await yearCalendar(sharer.settings, Math.max(...years));
          const perYear = years.map((y) => {
            const balance = yearBalance(sharer.settings, sharer.entries, calendar, y, today);
            const booked = entriesIn(daysOff, y).map((e) => `- ${entryText(e, sharer, calendar, y)}`);
            return [
              `${name}'s holidays ${y} (${sharer.settings.region}):`,
              balanceText(balance, today, { sick: false }),
              booked.length ? `Days off:\n${booked.join('\n')}` : 'No days off booked.',
            ].join('\n');
          });
          return textResult(`Today is ${today}. Sick leave is not shared.\n\n${perYear.join('\n\n')}`);
        } catch (e) {
          return toolError('Could not read the shared holidays', e);
        }
      },
    ),
  ];
}
