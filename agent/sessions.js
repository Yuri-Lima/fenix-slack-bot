import { lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { errorText } from '../utils/helpers.js';
import { DAY_MS, HOUR_MS } from '../utils/time.js';

// The one place that knows what the Agent SDK's process gets and leaves behind: its environment, and the folder it
// keeps conversations in. A conversation file holds every message, attached file and tool result of its thread, so it
// is deleted once its session can no longer be resumed (thread-context/store.js keeps sessions as long). The folder
// is Fenix's own (data/agent), never the ~/.claude of the person Fenix runs as.

/** Where the SDK keeps its conversations. */
const SESSIONS_DIR = join(resolvePath(config.dataDir), 'agent');
/** What grows in it: conversations, and the SDK's logs of tool calls. */
const SWEPT = ['projects', '.cache'];
/** A conversation not continued for this long is deleted; its session ended an hour before. */
const KEEP_MS = DAY_MS + HOUR_MS;

/**
 * Variables the SDK's process needs. Fenix's own tokens and keys are never among them.
 */
const NEEDED = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'NODE_EXTRA_CA_CERTS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'DISABLE_TELEMETRY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
];

/**
 * The environment of the SDK's process: what it needs, and its folder for everything it writes.
 * @returns {Record<string, string | undefined>}
 */
export function agentEnv() {
  mkdirSync(SESSIONS_DIR, { recursive: true, mode: 0o700 });
  return {
    ...Object.fromEntries(NEEDED.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])),
    HOME: SESSIONS_DIR,
    CLAUDE_CONFIG_DIR: SESSIONS_DIR,
  };
}

/**
 * Delete the files in a folder nobody used for KEEP_MS, and the folders this leaves empty. A file that cannot be
 * looked at (a dangling link, one just deleted) does not keep the others.
 * @param {string} dir
 * @param {number} [now] - epoch milliseconds
 * @returns {number} files deleted
 */
export function sweepConversations(dir, now = Date.now()) {
  let deleted = 0;
  /** @type {import('node:fs').Dirent[]} */
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0; // nothing kept yet
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    try {
      if (entry.isDirectory()) {
        deleted += sweepConversations(path, now);
        if (!readdirSync(path).length) rmdirSync(path);
      } else if (now - lstatSync(path).mtimeMs > KEEP_MS) {
        rmSync(path, { force: true });
        deleted++;
      }
    } catch {
      // looked at again in the next sweep
    }
  }
  return deleted;
}

/**
 * Delete old conversations now and then every hour.
 * @param {{ info: (message: string) => void, error: (message: string) => void }} logger
 * @returns {NodeJS.Timeout}
 */
export function startConversationSweep(logger) {
  const sweep = () => {
    try {
      const deleted = SWEPT.reduce((n, dir) => n + sweepConversations(join(SESSIONS_DIR, dir)), 0);
      if (deleted) logger.info(`Deleted ${deleted} conversation file(s) older than a day`);
    } catch (e) {
      logger.error(`Deleting old conversations failed: ${errorText(e)}`);
    }
  };
  sweep();
  return setInterval(sweep, HOUR_MS).unref();
}
