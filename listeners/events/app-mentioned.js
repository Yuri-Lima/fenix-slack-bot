import { sessionStore } from '../../thread-context/index.js';
import { errorText } from '../../utils/helpers.js';
import { GENERIC_ERROR_MESSAGE, screenRequest } from '../../utils/input-guard.js';
import { resolveUserName } from '../../utils/slack.js';
import { forwardedMessages } from '../../utils/slack-context.js';
import { replyWithAgent } from '../reply-with-agent.js';
import { withoutOwnMention } from './command-text.js';
import { runOwnerCommand } from './owner-commands.js';
import { answerPasswordRequest } from './password-request.js';

/** The answer to a mention, or a DM, that asks nothing. */
export const BARE_MENTION_REPLY = 'Hey! Ask me about a build, a flaky test, a YouTrack ticket, or the codebase.';

/**
 * Handle app_mention events and run the Fenix agent.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'app_mention'>} args
 * @returns {Promise<void>}
 */
export async function handleAppMentioned({ client, context, event, logger, say, sayStream, setStatus }) {
  // Apps post with a person's token too; only what people write themselves is answered, as in DMs
  if (/** @type {any} */ (event).bot_id) return;

  try {
    const channelId = event.channel;
    const text = event.text || '';
    const threadTs = event.thread_ts || event.ts;

    // Only Fenix's own mention goes: "assign it to @Dana" needs Dana's
    const cleanedText = withoutOwnMention(text, context.botUserId);
    // App mentions always come from a user; '' never matches an owner
    const userId = event.user ?? '';

    /** @param {{ text: string, blocks?: import('@slack/types').KnownBlock[] }} answer - shown to the person only */
    const replyPrivately = (answer) =>
      client.chat.postEphemeral({ channel: channelId, user: userId, thread_ts: threadTs, ...answer });

    // Owner commands run in code (owner-commands.js); for anyone else the text goes on to the agent
    const ran = await runOwnerCommand({
      client,
      event: /** @type {import('./owner-commands.js').CommandMessage} */ (event),
      botUserId: context.botUserId,
      botId: context.botId,
      logger,
      translateScope: { channel: channelId, threadTs },
      reply: (answer) => replyPrivately({ text: answer }),
    });
    if (ran) return;

    // Saved passwords are answered in code for anyone, before the input guard and the agent
    const answered = await answerPasswordRequest({
      client,
      event,
      botUserId: context.botUserId,
      teamId: context.teamId,
      logger,
      reply: replyPrivately,
    });
    if (answered) return;

    // Input guard + access gate: non-owners get a guard warning or the access-denied reply instead of the agent
    const gate = screenRequest(userId, cleanedText, logger);
    if (gate) {
      await say({ text: gate.reply, thread_ts: threadTs });
      return;
    }

    // Files shared with the mention (screenshots, PDFs and logs are read); a bare mention in a thread is about it
    const files = /** @type {any} */ (event).files;
    // A forwarded message (Forward / Share message) is the question too, even with nothing typed
    const forwarded = forwardedMessages(event);
    if (!cleanedText && !files?.length && !forwarded.length && !event.thread_ts) {
      await say({ text: BARE_MENTION_REPLY, thread_ts: threadTs });
      return;
    }

    // Add eyes reaction only to the first message (not threaded replies)
    if (!event.thread_ts) {
      await client.reactions.add({
        channel: channelId,
        timestamp: event.ts,
        name: 'eyes',
      });
    }

    const existingSessionId = sessionStore.getSession(channelId, threadTs, userId);
    const userName = await resolveUserName(client, userId);

    await replyWithAgent({
      text: cleanedText,
      forwarded,
      client,
      channelId,
      threadTs,
      messageTs: event.ts,
      userId,
      userName,
      existingSessionId,
      botUserId: context.botUserId,
      setStatus,
      sayStream,
      files,
    });
  } catch (e) {
    logger.error(`Failed to handle app mention: ${errorText(e)}`);
    await say({ text: GENERIC_ERROR_MESSAGE, thread_ts: event.thread_ts || event.ts });
  }
}
