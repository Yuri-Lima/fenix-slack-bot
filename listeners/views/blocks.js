import { clip } from '../../utils/helpers.js';

// The one home of the Block Kit shapes Fenix's messages and modals are built from: a text section, a context
// line, long text split into sections, a quote, and the approve / deny buttons of an owner decision. Builders
// use these instead of writing `{ type: 'section', text: { type: 'mrkdwn', … } }` out, so Slack's limits are
// applied in one place.

/** @typedef {import('@slack/types').KnownBlock} Block */

/** Characters Slack allows in a section's text. */
export const SECTION_TEXT_MAX = 3000;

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
 * Text split into as many sections as it needs, none over Slack's limit.
 * @param {string} text
 * @returns {Block[]}
 */
export function sectionChunks(text) {
  /** @type {Block[]} */
  const blocks = [];
  for (let i = 0; i < text.length; i += SECTION_TEXT_MAX) blocks.push(section(text.slice(i, i + SECTION_TEXT_MAX)));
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
