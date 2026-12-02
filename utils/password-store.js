import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { dropExpired, isActive } from './expiry.js';
import { errorText } from './helpers.js';
import { jsonStore } from './json-file.js';
import { nameWords } from './password-request.js';
import { randomToken } from './random-token.js';
import { createTokenReader } from './tokens.js';

// The one home of saved passwords: kept in data/passwords.json, each encrypted (AES-256-GCM) with a key that is not
// in data/ (FENIX_PASSWORD_KEY or ~/.fenix_password_key), until its `until`. An expired one is never given out and
// is deleted from the file within SWEEP_MS. The entry's ID and `until` are part of what is authenticated, so an
// entry whose end was edited in the file can no longer be read. Only openPassword() decrypts.

/**
 * @typedef {Object} SavedPassword
 * @property {string} id
 * @property {string} name - what people ask for it by
 * @property {string} savedBy - Slack user ID
 * @property {string} savedAt - ISO time
 * @property {string} until - ISO time it is deleted
 * @property {string} sealed - IV, authentication tag and ciphertext, base64
 */

/** How often expired passwords are deleted from the file. */
const SWEEP_MS = 60_000;
/** Shortest key accepted; `openssl rand -hex 32` gives 64 characters. */
const MIN_KEY_CHARS = 32;
const CIPHER = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const getKey = createTokenReader('FENIX_PASSWORD_KEY', '.fenix_password_key');

const store = jsonStore(
  join(resolvePath(config.dataDir), 'passwords.json'),
  () => /** @type {Record<string, SavedPassword>} */ ({}),
  { mode: 0o600 },
);

/**
 * Whether passwords can be saved: a long enough key is configured.
 * @returns {boolean}
 */
export const passwordsEnabled = () => (getKey()?.length ?? 0) >= MIN_KEY_CHARS;

/** The 32-byte encryption key. */
function cipherKey() {
  const key = getKey();
  if (!key || key.length < MIN_KEY_CHARS) throw new Error('FENIX_PASSWORD_KEY is not set');
  return createHash('sha256').update(key).digest();
}

/** @param {{ id: string, until: string }} entry */
const bound = ({ id, until }) => Buffer.from(`${id}|${until}`);

/**
 * @param {{ id: string, until: string }} entry
 * @param {string} password
 * @returns {string}
 */
function seal(entry, password) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(CIPHER, cipherKey(), iv).setAAD(bound(entry));
  const data = Buffer.concat([cipher.update(password, 'utf-8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
}

/**
 * The saved passwords that have not expired, by name; never the passwords themselves.
 * @param {Date} [now]
 * @returns {SavedPassword[]}
 */
export function savedPasswords(now = new Date()) {
  return Object.values(store.get())
    .filter((p) => isActive(p, now))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A saved password's entry.
 * @param {string} id
 * @param {Date} [now]
 * @returns {SavedPassword | null} null when there is none or it has expired
 */
export function findPassword(id, now = new Date()) {
  const entry = store.get()[id];
  return entry && isActive(entry, now) ? entry : null;
}

/**
 * The unexpired password already saved under a name (compared by its words, as people ask for it).
 * @param {string} name
 * @param {Date} [now]
 * @returns {SavedPassword | undefined}
 */
export function passwordNamed(name, now = new Date()) {
  const key = nameWords(name).join(' ');
  return savedPasswords(now).find((p) => nameWords(p.name).join(' ') === key);
}

/**
 * Save a password until `until`.
 * @param {{ name: string, password: string, savedBy: string, until: Date, now?: Date }} input - name already checked
 * @returns {SavedPassword}
 */
export function savePassword({ name, password, savedBy, until, now = new Date() }) {
  const entry = { id: randomToken(12), name, savedBy, savedAt: now.toISOString(), until: until.toISOString() };
  const saved = { ...entry, sealed: seal(entry, password) };
  store.set({ ...store.get(), [saved.id]: saved });
  return saved;
}

/**
 * Decrypt a password, to show it. Throws when the key has changed or the entry was altered.
 * @param {SavedPassword} entry
 * @returns {string}
 */
export function openPassword(entry) {
  const raw = Buffer.from(entry.sealed, 'base64');
  const decipher = createDecipheriv(CIPHER, cipherKey(), raw.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
    .setAAD(bound(entry))
    .setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf-8');
}

/**
 * Delete a saved password before its end.
 * @param {string} id
 * @returns {void}
 */
export function deletePassword(id) {
  const { [id]: _, ...rest } = store.get();
  store.set(rest);
}

/**
 * Delete the expired passwords from the file.
 * @param {Date} [now]
 * @returns {string[]} the names deleted
 */
export function sweepPasswords(now = new Date()) {
  /** @type {string[]} */
  const names = [];
  const dropped = dropExpired(
    store.get(),
    (p) => !isActive(p, now),
    (p) => names.push(p.name),
  );
  if (dropped) store.save();
  return names;
}

/**
 * Delete expired passwords now (those that ended while Fenix was stopped) and then every SWEEP_MS.
 * @param {{ info: (message: string) => void, error: (message: string) => void }} logger
 * @returns {NodeJS.Timeout}
 */
export function startPasswordSweep(logger) {
  const sweep = () => {
    try {
      for (const name of sweepPasswords()) logger.info(`Saved password expired and was deleted: ${name}`);
    } catch (e) {
      logger.error(`Deleting expired passwords failed: ${errorText(e)}`);
    }
  };
  sweep();
  return setInterval(sweep, SWEEP_MS).unref();
}
