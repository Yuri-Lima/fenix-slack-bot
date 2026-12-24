import { errorText } from '../../utils/helpers.js';
import { ACCESS_DENIED_MESSAGE, isAllowedNow } from '../../utils/input-guard.js';
import { askModal, askNotice } from '../../views/ask-fenix-builder.js';

/**
 * Handle the "Ask Fenix" message shortcut: open the question form for the message. It works in any conversation,
 * DMs between two people included, where Slack does not let an app be added. For owners and `allowedUserIds`.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackShortcutMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleAskFenixShortcut({ ack, shortcut, client, logger }) {
  await ack();
  try {
    const sc = /** @type {any} */ (shortcut);
    const view = isAllowedNow(sc.user?.id)
      ? askModal({
          channelId: sc.channel?.id || '',
          messageTs: sc.message?.ts || '',
          threadTs: sc.message?.thread_ts || '',
        })
      : askNotice(ACCESS_DENIED_MESSAGE);
    await client.views.open({ trigger_id: sc.trigger_id, view });
  } catch (e) {
    logger.error(`Failed to open the Ask Fenix modal: ${errorText(e)}`);
  }
}
