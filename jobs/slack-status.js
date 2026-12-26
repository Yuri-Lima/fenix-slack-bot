import { isActive } from '../utils/expiry.js';
import { errorText } from '../utils/helpers.js';
import { track } from '../utils/in-flight.js';
import { isOwner } from '../utils/input-guard.js';
import { escapeSlack } from '../utils/slack.js';
import { dropScheduled, scheduledStatuses, setStatus, statusLabel } from '../utils/slack-status.js';
import { HOUR_MS } from '../utils/time.js';

// The one place scheduled Slack statuses start (utils/slack-status.js): each is set when it is due, or at the next
// start if Fenix was down then, and its person is told by DM, also when it could not be set. Slack ends it.

const CHECK_MS = 30_000;
/** How long a status that cannot be set is tried again before its person is told. */
const GIVE_UP_MS = HOUR_MS;
/** Slack errors that may pass; any other answer from Slack would be the same again. */
const PASSING = new Set([
  'fatal_error',
  'internal_error',
  'partial_profile_set_failed',
  'profile_set_failed',
  'ratelimited',
  'request_timeout',
  'service_unavailable',
]);

/**
 * Set every status that is due.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ info: (m: string) => void, error: (m: string) => void }} logger
 * @param {Date} [now]
 */
export async function startDueStatuses(client, logger, now = new Date()) {
  for (const status of scheduledStatuses()) {
    const { id, userId } = status;
    const from = new Date(status.from);
    if (from > now) return;
    const tell = (/** @type {string} */ text) =>
      client.chat
        .postMessage({ channel: userId, text })
        .catch((e) => logger.error(`Telling ${userId} about their status failed: ${errorText(e)}`));
    const label = escapeSlack(statusLabel(status));
    if (!isOwner(userId)) {
      dropScheduled(id);
    } else if (!isActive(status, now)) {
      dropScheduled(id);
      await tell(`:warning: I was not running when your Slack status was due, and it has ended since: ${label}`);
    } else {
      try {
        await setStatus(client, userId, status);
        dropScheduled(id);
        logger.info(`Scheduled Slack status set for ${userId}`);
        await tell(`:white_check_mark: Your Slack status is set: ${label}`);
      } catch (e) {
        const code = /** @type {any} */ (e).data?.error;
        logger.error(`Setting the scheduled Slack status of ${userId} failed: ${errorText(e)}`);
        if ((!code || PASSING.has(code)) && now.getTime() - from.getTime() < GIVE_UP_MS) continue;
        dropScheduled(id);
        await tell(
          `:warning: I could not set your Slack status (${escapeSlack(errorText(e))}). Please set it: ${label}`,
        );
      }
    }
  }
}

/**
 * Set due statuses now and every CHECK_MS, one check at a time.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ info: (m: string) => void, error: (m: string) => void }} logger
 */
export async function startStatusSchedule(client, logger) {
  await track(startDueStatuses(client, logger)).catch((e) =>
    logger.error(`Checking for scheduled Slack statuses failed: ${errorText(e)}`),
  );
  setTimeout(() => void startStatusSchedule(client, logger), CHECK_MS).unref();
}
