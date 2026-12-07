import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

// The one way Fenix makes and checks random strings: record IDs (feedback, uploads, drafts, OAuth clients) and
// secrets (OAuth codes and tokens, MCP client tokens), how a secret is hashed for storage, and how two secrets
// are compared. Never build an ID from the clock: two records made in the same millisecond would share it.

/**
 * A URL-safe random string from the system's secure random source.
 * @param {number} [bytes] - random bytes; 12 is plenty for an ID, keep 32 for anything that grants access
 * @returns {string} base64url text, about 4/3 as many characters as `bytes`
 */
export function randomToken(bytes = 32) {
  return randomBytes(bytes).toString('base64url');
}

/** Letters and digits that are not mistaken for one another when read off a screen. */
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * A short code a person reads on one screen and types on another, e.g. "K7QM-2XWD" (about 39 bits).
 * @returns {string}
 */
export function randomCode() {
  const half = () => Array.from({ length: 4 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
  return `${half()}-${half()}`;
}

/**
 * How Fenix stores a secret: its SHA-256 hash, base64url. Tokens are kept only as this hash; a PKCE code
 * challenge is this hash of the verifier.
 * @param {string} value
 * @returns {string}
 */
export const hashSecret = (value) => createHash('sha256').update(value).digest('base64url');

/**
 * Constant-time string comparison, for anything secret (tokens, hashes, the Authorization header).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
