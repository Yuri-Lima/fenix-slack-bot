import { yearCalendar } from '../../integrations/public-holidays.js';
import { errorText } from '../../utils/helpers.js';
import { holidaysOf, removeEntry } from '../../utils/holiday-store.js';
import { localDay } from '../../utils/time.js';
import { section } from '../views/blocks.js';
import { holidayCard, rangeText } from '../views/holiday-builder.js';
import { ownerDecision } from './owner-decision.js';

/** Delete a booking from the holiday card. Only the owner whose booking it is can: the store finds only their own. */
export const handleHolidayDelete = ownerDecision('holiday card', async ({ action, userId }) => {
  const removed = removeEntry(userId, action.value || '');
  const person = holidaysOf(userId);
  const today = localDay(new Date());
  const note = removed ? `:wastebasket: Deleted: ${rangeText(removed)}.` : 'That booking was already deleted.';
  if (!person) return { text: note, blocks: [section(note)] };
  const year = Number((removed?.from ?? today).slice(0, 4));
  try {
    return holidayCard(person, await yearCalendar(person.settings, year), year, today, note);
  } catch (e) {
    // The booking is gone either way; the card says so rather than keeping its button
    const text = `${note} The card could not be drawn again (${errorText(e)}); send \`holidays\`.`;
    return { text, blocks: [section(text)] };
  }
});
