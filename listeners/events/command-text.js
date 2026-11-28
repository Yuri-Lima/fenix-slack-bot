// The one way a message becomes the text of a command Fenix runs in code (delete, report, limit, translate):
// Fenix's own mention removed (other people's mentions stay, `limit @Dana 5/day` needs them), trimmed, and one
// closing "." or "!" dropped. Every command parser reads its text through this.

/**
 * @param {string} text - the message text
 * @param {string} [botUserId] - Fenix's user ID, whose mention is removed
 * @returns {string}
 */
export const commandText = (text, botUserId) =>
  (botUserId ? text.replaceAll(`<@${botUserId}>`, '') : text).trim().replace(/[.!]$/, '');
