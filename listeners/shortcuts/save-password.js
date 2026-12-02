import { errorText } from '../../utils/helpers.js';
import { ACCESS_DENIED_MESSAGE, isAllowed, isBlocked } from '../../utils/input-guard.js';
import { passwordsEnabled } from '../../utils/password-store.js';
import { typedText } from '../../utils/slack.js';
import { PASSWORDS_OFF_MESSAGE } from '../events/password-request.js';
import { passwordNotice, saveModal } from '../views/password-builder.js';

/**
 * Handle the "Save password" message shortcut: the form to save a password, with the message's text filled in for
 * the person to cut down to the password. Slack sends the text with the shortcut; Fenix keeps and logs none of it.
 * For owners and allowed users, like saving in a message.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackShortcutMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleSavePasswordShortcut({ ack, shortcut, client, logger }) {
  await ack();
  try {
    const sc = /** @type {any} */ (shortcut);
    const may = isAllowed(sc.user.id) && !isBlocked(sc.user.id);
    const view = !may
      ? passwordNotice(ACCESS_DENIED_MESSAGE)
      : passwordsEnabled()
        ? saveModal(typedText(sc.message?.text ?? ''))
        : passwordNotice(PASSWORDS_OFF_MESSAGE);
    await client.views.open({ trigger_id: sc.trigger_id, view });
  } catch (e) {
    logger.error(`Save password shortcut failed: ${errorText(e)}`);
  }
}
