// The one way a message becomes the text Fenix reads: Fenix's own mention removed (other people's mentions stay:
// `limit @Dana 5/day` needs them, and so does "assign it to @Dana"), trimmed. Every command parser (delete, report,
// limit, translate, connect, holidays) reads its text through commandText(), and a mention's question through
// withoutOwnMention().

/**
 * A message without Fenix's own mention, trimmed.
 * @param {string} text - the message text
 * @param {string} [botUserId] - Fenix's user ID, whose mention is removed
 * @returns {string}
 */
export const withoutOwnMention = (text, botUserId) =>
  (botUserId ? text.replaceAll(`<@${botUserId}>`, '') : text).trim();

/**
 * A command's text: withoutOwnMention(), and one closing "." or "!" dropped.
 * @param {string} text - the message text
 * @param {string} [botUserId] - Fenix's user ID, whose mention is removed
 * @returns {string}
 */
export const commandText = (text, botUserId) => withoutOwnMention(text, botUserId).replace(/[.!]$/, '');
