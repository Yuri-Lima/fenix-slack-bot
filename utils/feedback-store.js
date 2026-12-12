import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { jsonStore } from './json-file.js';
import { randomToken } from './random-token.js';

// The one way Fenix keeps the feedback people give on its answers (the agent's feedback tools): data/feedback.json,
// 0600 since it holds what people wrote and their names, at most MAX_ENTRIES, the oldest dropped first.

const store = jsonStore(join(resolvePath(config.dataDir), 'feedback.json'), () => /** @type {FeedbackEntry[]} */ ([]), {
  mode: 0o600,
});
const MAX_ENTRIES = 500;

/** Feedback categories, used by the agent's feedback tools and their schemas. */
export const FEEDBACK_CATEGORIES = /** @type {const} */ (['bug', 'feature', 'ux', 'accuracy', 'praise', 'other']);
/** Feedback sentiments. */
export const FEEDBACK_SENTIMENTS = /** @type {const} */ (['positive', 'negative', 'neutral']);
/** @typedef {(typeof FEEDBACK_CATEGORIES)[number]} FeedbackCategory */
/** @typedef {(typeof FEEDBACK_SENTIMENTS)[number]} FeedbackSentiment */

/**
 * @typedef {Object} FeedbackEntry
 * @property {string} id
 * @property {string} userId
 * @property {string} userName
 * @property {string} originalText
 * @property {string} summary
 * @property {FeedbackCategory} category
 * @property {FeedbackSentiment} sentiment
 * @property {string} actionable
 * @property {string} ts
 * @property {'button' | 'conversation'} source
 * @property {string} [channelId] - where the rated reply or the conversation is
 * @property {string} [threadTs] - its thread
 * @property {string} [messageTs] - the reply that was rated (buttons) or the message that gave the feedback
 */

/**
 * Save a feedback entry.
 * @param {Omit<FeedbackEntry, 'id' | 'ts'>} entry
 * @returns {FeedbackEntry}
 */
export function addFeedback(entry) {
  const record = { id: `fb_${randomToken(12)}`, ts: new Date().toISOString(), ...entry };
  store.set([...store.get(), record].slice(-MAX_ENTRIES));
  return record;
}

/**
 * List feedback entries with optional filters.
 * @param {{ category?: string, sentiment?: string, userId?: string, limit?: number }} [filters]
 * @returns {FeedbackEntry[]}
 */
export function listFeedback(filters = {}) {
  let entries = store.get();
  if (filters.category) entries = entries.filter((e) => e.category === filters.category);
  if (filters.sentiment) entries = entries.filter((e) => e.sentiment === filters.sentiment);
  if (filters.userId) entries = entries.filter((e) => e.userId === filters.userId);
  return entries.toReversed().slice(0, filters.limit || 50);
}

/**
 * Get summary stats.
 * @returns {{ total: number, byCategory: Record<string, number>, bySentiment: Record<string, number>, recent: FeedbackEntry[] }}
 */
export function feedbackStats() {
  const entries = store.get();
  /** @type {Record<string, number>} */
  const byCategory = {};
  /** @type {Record<string, number>} */
  const bySentiment = {};
  for (const e of entries) {
    byCategory[e.category] = (byCategory[e.category] || 0) + 1;
    bySentiment[e.sentiment] = (bySentiment[e.sentiment] || 0) + 1;
  }
  return {
    total: entries.length,
    byCategory,
    bySentiment,
    recent: entries.slice(-5).reverse(),
  };
}
