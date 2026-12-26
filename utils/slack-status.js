import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { untilEnd } from './expiry.js';
import { jsonStore } from './json-file.js';
import { randomToken } from './random-token.js';
import { typedText } from './slack.js';
import { endLabel } from './time.js';
import { ownUserToken } from './user-token.js';

// The one way Fenix reads and changes a person's Slack status, and the home of the ones scheduled for later
// (data/slack-statuses.json): Slack ends a status by itself but cannot start one. Slack lets only a person's own token
// change their status, so this works for the owner of the user token alone. jobs/slack-status.js sets what is due.

/** The permission the user token needs. */
const STATUS_SCOPE = 'users.profile:write';
/** Longest status text Slack takes. */
export const MAX_STATUS_CHARS = 100;
/** Most statuses waiting for one person. */
const MAX_SCHEDULED = 20;

/** Why a status cannot be changed, for whoever asked. */
export const NO_STATUS_TOKEN =
  'I can only change the Slack status of the person whose Slack user token I have, and that token needs the ' +
  `permission ${STATUS_SCOPE}. How to set it up is in the README, under "Slack status".`;

/**
 * `until`: ISO time Slack takes it away, or null for until it is changed.
 * @typedef {{ emoji: string, text: string, until: string | null }} SlackStatus
 */
/** @typedef {SlackStatus & { id: string, userId: string, from: string }} ScheduledStatus - `from`: ISO time it starts */

const store = jsonStore(
  join(resolvePath(config.dataDir), 'slack-statuses.json'),
  () => /** @type {ScheduledStatus[]} */ ([]),
  { mode: 0o600, key: 'scheduled' },
);

/**
 * A status as plain text: ":palm_tree: On vacation, until the end of Wed 6 Jan (Europe/Berlin)".
 * @param {SlackStatus} status
 * @returns {string}
 */
export function statusLabel({ emoji, text, until }) {
  const end = untilEnd(until);
  return `${[emoji, text].filter(Boolean).join(' ')}, ${end ? `until ${endLabel(end)}` : 'until it is changed'}`;
}

/**
 * Whether Fenix can change this person's status.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
export const canChangeStatus = async (client, userId) => Boolean(await ownUserToken(client, userId, STATUS_SCOPE));

/**
 * The status someone has now.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId
 * @returns {Promise<SlackStatus | null>} null when none is set
 */
export async function currentStatus(client, userId) {
  const profile = (await client.users.info({ user: userId })).user?.profile;
  const { status_emoji: emoji = '', status_text: text = '', status_expiration: until } = profile ?? {};
  if (!emoji && !text) return null;
  return { emoji, text: typedText(text), until: until ? new Date(until * 1000).toISOString() : null };
}

/**
 * Set someone's status now, or clear it.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId
 * @param {SlackStatus | null} status - null clears it
 */
export async function setStatus(client, userId, status) {
  const token = await ownUserToken(client, userId, STATUS_SCOPE);
  if (!token) throw new Error(NO_STATUS_TOKEN);
  const end = untilEnd(status?.until);
  await client.users.profile.set({
    token,
    profile: {
      status_text: status?.text ?? '',
      status_emoji: status?.emoji ?? '',
      status_expiration: end ? Math.floor(end.getTime() / 1000) : 0,
    },
  });
}

/**
 * The statuses waiting to start, the next one first.
 * @param {string} [userId] - only this person's
 * @returns {ScheduledStatus[]}
 */
export const scheduledStatuses = (userId) =>
  store
    .get()
    .filter((s) => !userId || s.userId === userId)
    .sort((a, b) => a.from.localeCompare(b.from));

/**
 * Keep a status until it starts.
 * @param {string} userId
 * @param {SlackStatus} status
 * @param {Date} from
 * @returns {boolean} false when too many are waiting for this person
 */
export function scheduleStatus(userId, { emoji, text, until }, from) {
  if (scheduledStatuses(userId).length >= MAX_SCHEDULED) return false;
  store.set([...store.get(), { id: randomToken(6), userId, emoji, text, until, from: from.toISOString() }]);
  return true;
}

/**
 * Forget a scheduled status: it was cancelled, or it started.
 * @param {string} id
 * @returns {boolean} false when it was gone already
 */
export function dropScheduled(id) {
  const all = store.get();
  const left = all.filter((s) => s.id !== id);
  if (left.length < all.length) store.set(left);
  return left.length < all.length;
}
