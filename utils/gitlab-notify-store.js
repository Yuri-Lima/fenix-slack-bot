import { db } from './db.js';
import { DAY_MS } from './time.js';

// The one home of what Fenix remembers to tell people about GitLab pipelines once: which pipeline was told, for which
// failed jobs and in which messages, who turned the messages off, and single values such as when GitLab was last
// looked at. IDs, job names and times only, never titles.

/** A pipeline this long untouched is forgotten; a retry after that is told as new. */
const KEEP_MS = 30 * DAY_MS;

/**
 * A message about a pipeline: who or where it is for, and where it is. `ts` null when Slack refused it for good.
 * `about`: the GitLab user it is about, when it went to their manager.
 * @typedef {{ to: string, channel: string, ts: string | null, about?: string }} ToldMessage
 */

/**
 * `failing` and `passing` while not everyone was told yet, so an interrupted one is finished rather than begun again.
 * @typedef {{ state: 'failing' | 'failed' | 'passing' | 'passed', jobs: string[], messages: ToldMessage[] }} ToldPipeline
 */

/**
 * What was told about a pipeline.
 * @param {number} id
 * @returns {ToldPipeline | null}
 */
export function toldPipeline(id) {
  const row = /** @type {any} */ (
    db().prepare('SELECT state, jobs, messages FROM gitlab_pipelines WHERE id = ?').get(id)
  );
  return row ? { state: row.state, jobs: JSON.parse(row.jobs), messages: JSON.parse(row.messages) } : null;
}

/**
 * Remember what was told about a pipeline, and forget the old ones.
 * @param {number} id
 * @param {ToldPipeline} told
 */
export function saveTold(id, { state, jobs, messages }) {
  const now = Date.now();
  db()
    .prepare('INSERT OR REPLACE INTO gitlab_pipelines (id, state, jobs, messages, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, state, JSON.stringify(jobs), JSON.stringify(messages), now);
  db()
    .prepare('DELETE FROM gitlab_pipelines WHERE updated_at < ?')
    .run(now - KEEP_MS);
}

/**
 * A single remembered value.
 * @param {string} name
 * @returns {string | null}
 */
export function note(name) {
  const row = /** @type {any} */ (db().prepare('SELECT value FROM gitlab_notes WHERE name = ?').get(name));
  return row?.value ?? null;
}

/**
 * @param {string} name
 * @param {string} value
 */
export function setNote(name, value) {
  db().prepare('INSERT OR REPLACE INTO gitlab_notes (name, value) VALUES (?, ?)').run(name, value);
}

/** @param {string} userId @param {string} about */
const mutedNote = (userId, about) => `muted:${userId}${about && `:${about}`}`;

/**
 * Whether someone turned their messages about GitLab off.
 * @param {string} userId
 * @param {string} [about] - only those about this GitLab user, whose manager they are
 * @returns {boolean}
 */
export const isMuted = (userId, about = '') => note(mutedNote(userId, about)) === 'yes';

/**
 * Turn someone's messages about GitLab off or on.
 * @param {string} userId
 * @param {boolean} muted
 * @param {string} [about] - only those about this GitLab user, whose manager they are
 */
export const setMuted = (userId, muted, about = '') => setNote(mutedNote(userId, about), muted ? 'yes' : 'no');
