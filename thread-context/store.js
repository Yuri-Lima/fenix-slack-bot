import { dropExpired } from '../utils/expiry.js';
import { DAY_SEC } from '../utils/time.js';
/**
 * What a thread's agent session has cost so far. The SDK reports a resumed session's usage as the running
 * total of the whole thread, so the next reply's own usage is its total minus these.
 * @typedef {Pick<import('../utils/usage-store.js').UsageRecord, 'models' | 'costUsd'>} ThreadTotals
 */

/**
 * @typedef {Object} StoreEntry
 * @property {string} sessionId
 * @property {number} timestamp
 * @property {ThreadTotals | null} totals
 * @property {string | null} seenTs - the last question answered in the thread; later messages are new to the session
 * @property {Set<string>} replies - ts of the replies it wrote, which it knows without reading them again
 */

/**
 * Key identifying a Slack thread, which has one in-flight run at a time.
 * @param {string} channelId
 * @param {string} threadTs
 * @returns {string}
 */
export function threadKey(channelId, threadTs) {
  return `${channelId}:${threadTs}`;
}

/** @param {string} channelId @param {string} threadTs @param {string} userId */
const sessionKey = (channelId, threadTs, userId) => `${threadKey(channelId, threadTs)}:${userId}`;

/**
 * In-memory session ID store with TTL-based cleanup. Each person has their own session in a thread: what one asked,
 * and what Fenix's tools returned for them, is never in the conversation another continues.
 */
export class SessionStore {
  /**
   * @param {number} [ttlSeconds] - default one day
   * @param {number} [maxEntries=1000]
   */
  constructor(ttlSeconds = DAY_SEC, maxEntries = 1000) {
    /** @type {Map<string, StoreEntry>} */
    this._store = new Map();
    /** @private @type {number} */
    this._ttlSeconds = ttlSeconds;
    /** @private @type {number} */
    this._maxEntries = maxEntries;
  }

  /**
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {string | null}
   */
  getSession(channelId, threadTs, userId) {
    return this._entry(channelId, threadTs, userId)?.sessionId ?? null;
  }

  /**
   * The session's running usage totals after its last reply, or null.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {ThreadTotals | null}
   */
  getTotals(channelId, threadTs, userId) {
    return this._entry(channelId, threadTs, userId)?.totals ?? null;
  }

  /**
   * What the session already knows of its thread: the question it last answered (later messages are new to it), and
   * its own replies.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {{ seenTs: string | null, replies: ReadonlySet<string> }}
   */
  getKnown(channelId, threadTs, userId) {
    const entry = this._entry(channelId, threadTs, userId);
    return { seenTs: entry?.seenTs ?? null, replies: entry?.replies ?? new Set() };
  }

  /**
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @param {string} sessionId
   * @param {ThreadTotals | null} [totals] - The session's running usage totals after this reply
   * @param {string | null} [seenTs] - The question this reply answered
   * @returns {void}
   */
  setSession(channelId, threadTs, userId, sessionId, totals = null, seenTs = null) {
    const replies = this._entry(channelId, threadTs, userId)?.replies ?? new Set();
    this._store.set(sessionKey(channelId, threadTs, userId), {
      sessionId,
      timestamp: Date.now(),
      totals,
      seenTs,
      replies,
    });
    this._cleanup();
  }

  /**
   * Note a reply the session wrote.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @param {string} ts
   * @returns {void}
   */
  addReply(channelId, threadTs, userId, ts) {
    this._entry(channelId, threadTs, userId)?.replies.add(ts);
  }

  /**
   * @private
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {StoreEntry | null}
   */
  _entry(channelId, threadTs, userId) {
    const key = sessionKey(channelId, threadTs, userId);
    const entry = this._store.get(key);
    if (!entry) return null;
    if (Date.now() - entry.timestamp > this._ttlSeconds * 1000) {
      this._store.delete(key);
      return null;
    }
    return entry;
  }

  /**
   * Forget one person's session in a thread.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {void}
   */
  dropSession(channelId, threadTs, userId) {
    this._store.delete(sessionKey(channelId, threadTs, userId));
  }

  /**
   * Forget every person's session in a thread.
   * @param {string} channelId
   * @param {string} threadTs
   * @returns {void}
   */
  deleteSession(channelId, threadTs) {
    const thread = sessionKey(channelId, threadTs, '');
    for (const key of this._store.keys()) if (key.startsWith(thread)) this._store.delete(key);
  }

  /**
   * @private
   * @returns {void}
   */
  _cleanup() {
    const now = Date.now();
    dropExpired(this._store, (entry) => now - entry.timestamp > this._ttlSeconds * 1000);
    if (this._store.size > this._maxEntries) {
      const sorted = [...this._store.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
      const toRemove = sorted.slice(0, this._store.size - this._maxEntries);
      for (const [key] of toRemove) {
        this._store.delete(key);
      }
    }
  }
}
