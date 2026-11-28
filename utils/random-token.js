import { randomBytes } from 'node:crypto';

// The one way Fenix makes random strings: record IDs (feedback, uploads, drafts, OAuth
// clients) and secrets (OAuth codes and tokens, MCP client tokens). Never build an ID
// from the clock: two records made in the same millisecond would share it.

/**
 * A URL-safe random string from the system's secure random source.
 * @param {number} [bytes] - random bytes; 12 is plenty for an ID, keep 32 for anything that grants access
 * @returns {string} base64url text, about 4/3 as many characters as `bytes`
 */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}
