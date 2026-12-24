import { setMuted } from '../../utils/gitlab-notify-store.js';
import { errorText } from '../../utils/helpers.js';
import { muteAnswer, readMute } from '../../views/gitlab-notify-builder.js';

/**
 * Turn the direct messages about failed pipelines, or a manager's about one person, off or on again, for whoever clicks
 * and nobody else.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleGitlabMute({ ack, body, client, logger }) {
  await ack();
  try {
    const b = /** @type {any} */ (body);
    const { muted, about } = readMute(b.actions[0].value);
    setMuted(b.user.id, muted, about);
    await client.chat.postMessage({ channel: b.channel.id, thread_ts: b.message.ts, ...muteAnswer(muted, about) });
  } catch (e) {
    logger.error(`Turning GitLab messages off or on failed: ${errorText(e)}`);
  }
}
