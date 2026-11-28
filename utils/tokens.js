import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

/** How long a missing token is remembered before the file is read again, so one added later is still found. */
const MISSING_RECHECK_MS = 60_000;

/**
 * The one way Fenix reads a secret token: the env var first, then a dotfile under $HOME. A found token is kept;
 * a missing one is looked for again after MISSING_RECHECK_MS, not on every call.
 * @param {string} envVar - Environment variable name (e.g. 'TEAMCITY_TOKEN')
 * @param {string} fileName - Dotfile name under $HOME (e.g. '.teamcity_token')
 * @returns {() => string | null}
 */
export function createTokenReader(envVar, fileName) {
  /** @type {string | null} */
  let cached = null;
  let missingSince = 0;
  return function getToken() {
    if (cached) return cached;
    if (missingSince && Date.now() - missingSince < MISSING_RECHECK_MS) return null;
    try {
      cached = process.env[envVar] || readFileSync(`${homedir()}/${fileName}`, 'utf-8').trim() || null;
    } catch {
      cached = null;
    }
    missingSince = cached ? 0 : Date.now();
    return cached;
  };
}
