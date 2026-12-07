import { clip } from '../../utils/helpers.js';

// The one home of the Block Kit shapes Fenix's messages and modals are built from: a text section, a context
// line, long text split into sections, a quote, and the approve / deny buttons of an owner decision. Builders
// use these instead of writing `{ type: 'section', text: { type: 'mrkdwn', … } }` out, so Slack's limits are
// applied in one place.

/** @typedef {import('@slack/types').KnownBlock} Block */

/** Characters Slack allows in a section's text. */
const SECTION_TEXT_MAX = 3000;
/** Longer than any escaped character Slack uses (&amp;). */
const MAX_ENTITY_CHARS = 6;

/**
 * A mrkdwn section; text longer than Slack allows is clipped (see sectionChunks to keep all of it).
 * @param {string} text
 * @returns {Block}
 */
export const section = (text) => ({ type: 'section', text: { type: 'mrkdwn', text: clip(text, SECTION_TEXT_MAX) } });

/**
 * A context line (small grey text).
 * @param {string} text
 * @returns {Block}
 */
export const context = (text) => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });

/**
 * Text split into as many sections as it needs, none over Slack's limit: between lines where it can, and never inside
 * an escaped character or out of a quote.
 * @param {string} text
 * @returns {Block[]}
 */
export function sectionChunks(text) {
  /** @type {Block[]} */
  const blocks = [];
  let rest = text;
  while (rest.length > SECTION_TEXT_MAX) {
    let at = rest.lastIndexOf('\n', SECTION_TEXT_MAX);
    if (at < SECTION_TEXT_MAX / 2) at = SECTION_TEXT_MAX - MAX_ENTITY_CHARS;
    // Not inside an escaped character (&amp;)
    const entity = rest.lastIndexOf('&', at - 1);
    if (entity > at - MAX_ENTITY_CHARS && !rest.slice(entity, at).includes(';')) at = entity;
    blocks.push(section(rest.slice(0, at)));
    const line = rest.slice(rest.lastIndexOf('\n', at - 1) + 1, at);
    const cutLine = rest[at] !== '\n';
    // The rest of a quoted line stays quoted, so it never reads as Fenix's own words
    rest = `${cutLine && line.startsWith('>') ? '>' : ''}${rest.slice(cutLine ? at : at + 1)}`;
  }
  if (rest) blocks.push(section(rest));
  return blocks;
}

/**
 * Text as a Slack quote, every line marked.
 * @param {string} text
 * @returns {string}
 */
export const quote = (text) =>
  text
    .split('\n')
    .map((line) => `>${line}`)
    .join('\n');

/**
 * The buttons of an owner decision: a green one and a red one carrying the same value.
 * @param {string} value - what the handler needs, e.g. the request or draft ID
 * @param {{ id: string, text: string }} approve
 * @param {{ id: string, text: string }} deny
 * @returns {Block}
 */
export const decisionButtons = (value, approve, deny) => ({
  type: 'actions',
  elements: [
    {
      type: 'button',
      style: 'primary',
      action_id: approve.id,
      value,
      text: { type: 'plain_text', text: approve.text },
    },
    { type: 'button', style: 'danger', action_id: deny.id, value, text: { type: 'plain_text', text: deny.text } },
  ],
});

/**
 * A context line that ends with when a request expires, in the reader's own time zone.
 * @param {string} lead
 * @param {number} expiresAt - epoch seconds
 * @param {string} fallback - shown where Slack cannot format dates, e.g. "in 5 minutes"
 * @returns {Block}
 */
export const expiresContext = (lead, expiresAt, fallback) =>
  context(`${lead} · expires <!date^${expiresAt}^{time}|${fallback}>`);
