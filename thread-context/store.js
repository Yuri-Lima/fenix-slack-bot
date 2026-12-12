import { db } from '../utils/db.js';
import { DAY_SEC } from '../utils/time.js';

// The one way Fenix remembers which agent session continues a conversation: one session ID per person in a thread,
// in the sessions table of Fenix's database (utils/db.js), so a restart loses none. Never the messages themselves.
/**
 * What a thread's agent session has cost so far. The SDK reports a resumed session's usage as the running
 * total of the whole thread, so the next reply's own usage is its total minus these.
 * @typedef {Pick<import('../utils/usage-store.js').UsageRecord, 'models' | 'costUsd'>} ThreadTotals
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

/**
 * @typedef {Object} SessionRow
 * @property {string} session_id
 * @property {string | null} totals
 * @property {string | null} seen_ts
 * @property {string} replies
 */

/**
 * Session ID store, kept in Fenix's database so a restart or deploy does not lose the thread a follow-up continues
 * (the conversations themselves are files in data/agent). Each person has their own session in a thread: what one
 * asked, and what Fenix's tools returned for them, is never in the conversation another continues. Entries expire
 * a day after their last reply; past maxEntries the oldest go first.
 */
export class SessionStore {
  /**
   * @param {number} [ttlSeconds] - default one day
   * @param {number} [maxEntries=1000]
   * @param {import('node:sqlite').DatabaseSync} [database] - default Fenix's database (utils/db.js)
   */
  constructor(ttlSeconds = DAY_SEC, maxEntries = 1000, database = undefined) {
    /** @private @type {number} */
    this._ttlMs = ttlSeconds * 1000;
    /** @private @type {number} */
    this._maxEntries = maxEntries;
    /** @private @type {import('node:sqlite').DatabaseSync | undefined} */
    this._database = database;
  }

  /**
   * @private
   * @param {string} sql
   */
  _sql(sql) {
    return (this._database ?? db()).prepare(sql);
  }

  /** @private Entries last answered before this are expired. */
  _cutoff() {
    return Date.now() - this._ttlMs;
  }

  /**
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {string | null}
   */
  getSession(channelId, threadTs, userId) {
    return this._entry(channelId, threadTs, userId)?.session_id ?? null;
  }

  /**
   * The session's running usage totals after its last reply, or null.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {ThreadTotals | null}
   */
  getTotals(channelId, threadTs, userId) {
    const totals = this._entry(channelId, threadTs, userId)?.totals;
    return totals ? JSON.parse(totals) : null;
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
    return { seenTs: entry?.seen_ts ?? null, replies: new Set(entry ? JSON.parse(entry.replies) : []) };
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
    const cutoff = this._cutoff();
    // An entry that has not expired keeps the replies it wrote; the row keeps its place among the oldest
    this._sql(
      `INSERT INTO sessions (channel_id, thread_ts, user_id, session_id, updated_at, totals, seen_ts)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel_id, thread_ts, user_id) DO UPDATE SET
         session_id = excluded.session_id, totals = excluded.totals, seen_ts = excluded.seen_ts,
         replies = CASE WHEN updated_at > ? THEN replies ELSE '[]' END, updated_at = excluded.updated_at`,
    ).run(channelId, threadTs, userId, sessionId, Date.now(), totals && JSON.stringify(totals), seenTs, cutoff);
    this._sql('DELETE FROM sessions WHERE updated_at <= ?').run(cutoff);
    this._sql(
      `DELETE FROM sessions WHERE rowid IN (SELECT rowid FROM sessions ORDER BY updated_at, rowid
       LIMIT max(0, (SELECT count(*) FROM sessions) - ?))`,
    ).run(this._maxEntries);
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
    this._sql(
      `UPDATE sessions SET replies = json_insert(replies, '$[#]', ?)
       WHERE channel_id = ? AND thread_ts = ? AND user_id = ? AND updated_at > ?`,
    ).run(ts, channelId, threadTs, userId, this._cutoff());
  }

  /**
   * @private
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {SessionRow | undefined}
   */
  _entry(channelId, threadTs, userId) {
    return /** @type {SessionRow | undefined} */ (
      this._sql(
        `SELECT session_id, totals, seen_ts, replies FROM sessions
         WHERE channel_id = ? AND thread_ts = ? AND user_id = ? AND updated_at > ?`,
      ).get(channelId, threadTs, userId, this._cutoff())
    );
  }

  /**
   * Forget one person's session in a thread.
   * @param {string} channelId
   * @param {string} threadTs
   * @param {string} userId
   * @returns {void}
   */
  dropSession(channelId, threadTs, userId) {
    this._sql('DELETE FROM sessions WHERE channel_id = ? AND thread_ts = ? AND user_id = ?').run(
      channelId,
      threadTs,
      userId,
    );
  }

  /**
   * Forget every person's session in a thread.
   * @param {string} channelId
   * @param {string} threadTs
   * @returns {void}
   */
  deleteSession(channelId, threadTs) {
    this._sql('DELETE FROM sessions WHERE channel_id = ? AND thread_ts = ?').run(channelId, threadTs);
  }
}
