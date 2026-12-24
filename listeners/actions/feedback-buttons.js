import { addFeedback } from '../../utils/feedback-store.js';
import { errorText } from '../../utils/helpers.js';
import { resolveUserName } from '../../utils/slack.js';
import { BAD_FEEDBACK, GOOD_FEEDBACK } from '../../views/feedback-builder.js';

/** What each feedback button records and answers. */
const BUTTONS = {
  [GOOD_FEEDBACK]: {
    entry: {
      originalText: '(thumbs up button)',
      summary: 'Positive quick feedback on bot response',
      category: /** @type {const} */ ('praise'),
      sentiment: /** @type {const} */ ('positive'),
      actionable: 'Keep doing what worked in this response',
    },
    reply: 'Glad that was helpful! :tada: Your feedback has been recorded.',
  },
  [BAD_FEEDBACK]: {
    entry: {
      originalText: '(thumbs down button)',
      summary: 'Negative quick feedback on bot response',
      category: /** @type {const} */ ('accuracy'),
      sentiment: /** @type {const} */ ('negative'),
      actionable: 'Review what went wrong in this response',
    },
    reply:
      "Sorry that wasn't helpful. :slightly_frowning_face: Your feedback has been recorded. Want to tell me more? Just reply in this thread with details and I'll save that too.",
  },
};

/**
 * Handle feedback button interactions: record which reply was rated, and answer the person.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockFeedbackButtonsAction>} args
 * @returns {Promise<void>}
 */
export async function handleFeedbackButton({ ack, body, client, context, logger }) {
  await ack();

  try {
    const userId = /** @type {string} */ (context.userId);
    const channelId = /** @type {string} */ (body.channel?.id);
    const messageTs = /** @type {string} */ (body.message?.ts);
    const feedbackValue = body.actions[0].value;

    const userName = await resolveUserName(client, userId);
    const button = feedbackValue === GOOD_FEEDBACK ? BUTTONS[GOOD_FEEDBACK] : BUTTONS[BAD_FEEDBACK];
    addFeedback({
      userId,
      userName,
      ...button.entry,
      source: 'button',
      channelId,
      threadTs: body.message?.thread_ts || messageTs,
      messageTs,
    });
    await client.chat.postEphemeral({ channel: channelId, user: userId, thread_ts: messageTs, text: button.reply });

    logger.debug(`Feedback saved: value=${feedbackValue}, user=${userName}, message_ts=${messageTs}`);
  } catch (e) {
    logger.error(`Failed to handle feedback: ${errorText(e)}`);
  }
}
