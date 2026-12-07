import { dropExpired } from './expiry.js';
import { randomToken } from './random-token.js';
import { nowSec } from './time.js';

// Changes the agent wants to make, waiting for the person it works for to click Confirm. What they confirm is the
// exact change Fenix shows them (agent/tools/confirmed.js), not the model's description of it, so text the model read
// in a ticket, a log or a thread can never make a change by itself. In memory: a restart drops what is waiting.

/** How long a change waits for the click. */
export const ACTION_TTL_SEC = 30 * 60;
/** Most changes waiting for one person, so a run cannot bury them in buttons. */
const MAX_PER_PERSON = 10;

/**
 * @typedef {Object} PendingAction
 * @property {string} id
 * @property {string} userId - the only one who may confirm or cancel it
 * @property {string} name - the tool, for the log
 * @property {string} what - the change, as shown (mrkdwn)
 * @property {() => Promise<{ content: Array<{ type: 'text', text: string }>, isError?: boolean }>} run
 * @property {(userId: string) => boolean} may - checked again on the click
 * @property {number} expiresAt - epoch seconds
 */

/** @type {Map<string, PendingAction>} */
const waiting = new Map();

const prune = () => dropExpired(waiting, (a) => a.expiresAt <= nowSec());

/**
 * Hold a change until it is confirmed.
 * @param {Omit<PendingAction, 'id' | 'expiresAt'>} action
 * @returns {PendingAction | null} null when too many are waiting for this person
 */
export function holdAction(action) {
  prune();
  if ([...waiting.values()].filter((a) => a.userId === action.userId).length >= MAX_PER_PERSON) return null;
  const held = { ...action, id: randomToken(12), expiresAt: nowSec() + ACTION_TTL_SEC };
  waiting.set(held.id, held);
  return held;
}

/**
 * Drop a change that could not be shown.
 * @param {string} id
 */
export const dropAction = (id) => waiting.delete(id);

/**
 * Take a change for a decision; each can be decided once, by the person it waits for.
 * @param {string} id
 * @param {string} userId - who clicked
 * @returns {PendingAction | 'gone' | { waitsFor: string }}
 */
export function takeAction(id, userId) {
  prune();
  const action = waiting.get(id);
  if (!action) return 'gone';
  if (action.userId !== userId) return { waitsFor: action.userId };
  waiting.delete(id);
  return action;
}
