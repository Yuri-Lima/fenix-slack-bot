import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomToken } from './random-token.js';

// The one way Fenix keeps state in data/ as JSON files, written whole through a temporary file and a rename, so a
// crash or restart mid-write never leaves half a file. A store that is read often uses jsonStore() (read once,
// then served from memory). State written row by row on every event (sessions, strikes, the usage log, the failure
// log) is in Fenix's database instead (utils/db.js).

/**
 * Read a JSON file, or `fallback` when it is missing or unreadable.
 * @template T
 * @param {string} path
 * @param {T} fallback
 * @returns {T}
 */
export function readJsonFile(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return fallback;
  }
}

/**
 * Write a JSON file atomically, creating its folder.
 * @param {string} path
 * @param {unknown} data
 * @param {{ mode?: number }} [options] - file mode, e.g. 0o600 for files holding secrets or hashes
 */
export function writeJsonFile(path, data, { mode } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpFor(path);
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', ...(mode ? { mode } : {}) });
    renameSync(tmp, path);
  } catch (e) {
    // A write that failed halfway (disk full) leaves no temporary file behind
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * A temporary file next to `path`, its own for each write, so two writers (two processes, or a crash leftover)
 * never rename each other's half-written file.
 * @param {string} path
 */
const tmpFor = (path) => `${path}.${process.pid}.${randomToken(6)}.tmp`;

/**
 * A data/ file read once, then served from memory. `set` replaces the value and writes the file; `save` writes
 * the value after it was changed in place.
 * @template T
 * @param {string} path
 * @param {() => T} empty - the value while the file does not exist (or cannot be read)
 * @param {{ mode?: number, key?: string }} [options] - mode: file mode, e.g. 0o600; key: the file holds
 *   `{ [key]: value }` rather than the value itself (the shape some files were first written in)
 * @returns {{ get: () => T, set: (value: T) => void, save: () => void }}
 */
export function jsonStore(path, empty, { mode, key } = {}) {
  /** @type {T | undefined} */
  let value;
  const get = () => {
    if (value === undefined) {
      const raw = readJsonFile(path, /** @type {any} */ (null));
      value = /** @type {T} */ ((key ? raw?.[key] : raw) ?? empty());
    }
    return /** @type {T} */ (value);
  };
  const write = () => writeJsonFile(path, key ? { [key]: get() } : get(), { mode });
  return {
    get,
    set: (next) => {
      const before = get();
      value = next;
      try {
        write();
      } catch (e) {
        value = before; // what could not be kept is not served either
        throw e;
      }
    },
    save: write,
  };
}
