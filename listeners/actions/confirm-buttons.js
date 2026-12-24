import { errorText } from '../../utils/helpers.js';
import { takeAction } from '../../utils/pending-actions.js';
import { escapeSlack } from '../../utils/slack.js';
import { CONFIRM_ACTION, confirmedMessage } from '../../views/confirm-builder.js';

/**
 * A tool's result text in a message: its Markdown bold as Slack's, everything else literal.
 * @param {string} text
 */
const shown = (text) => escapeSlack(text).replace(/\*\*/g, '*');

/**
 * Confirm or cancel a change the agent wants to make. Only the person it works for can, and only while they may.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>} args
 * @returns {Promise<void>}
 */
export async function handleConfirmDecision({ ack, body, client, logger }) {
  await ack();
  const userId = body.user.id;
  const channel = body.channel?.id ?? '';
  const ts = body.message?.ts ?? '';
  try {
    const action = takeAction(body.actions[0].value || '', userId);
    if (typeof action === 'object' && 'waitsFor' in action) {
      const text = `Only <@${action.waitsFor}> can decide this.`;
      await client.chat.postEphemeral({ channel, user: userId, thread_ts: body.message?.thread_ts, text });
      return;
    }
    const update = (/** @type {string} */ text) => client.chat.update({ channel, ts, ...confirmedMessage(text) });
    if (action === 'gone') {
      await update(':hourglass: This expired or was already decided. Nothing was changed.');
      return;
    }
    if (body.actions[0].action_id !== CONFIRM_ACTION || !action.may(userId)) {
      await update(`:no_entry: Cancelled by <@${userId}>. Nothing was changed.`);
      return;
    }
    const result = await action.run().catch((e) => ({ content: [{ text: errorText(e) }], isError: true }));
    logger.info(`Confirmed: ${action.name} by ${userId}${result.isError ? ' (failed)' : ''}`);
    const icon = result.isError ? ':warning:' : ':white_check_mark:';
    await update(`${icon} <@${userId}> confirmed. ${shown(result.content[0].text)}`);
  } catch (e) {
    logger.error(`Deciding a change failed: ${errorText(e)}`);
  }
}
