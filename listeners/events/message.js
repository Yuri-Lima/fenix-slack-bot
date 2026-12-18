import { config } from '../../config.js';
import { sessionStore } from '../../thread-context/index.js';
import { errorText } from '../../utils/helpers.js';
import { GENERIC_ERROR_MESSAGE, isAllowed, isHolidayReader, screenRequest } from '../../utils/input-guard.js';
import { maskSecrets } from '../../utils/mask-secrets.js';
import { mayHoldPassword, PASSWORD_TEXT } from '../../utils/password-request.js';
import { escapeSlack, isUserMessage, resolveUserName, typedText } from '../../utils/slack.js';
import { forwardedMessages } from '../../utils/slack-context.js';
import { replyWithAgent } from '../reply-with-agent.js';
import { quote } from '../views/blocks.js';
import { BARE_MENTION_REPLY } from './app-mentioned.js';
import { withoutOwnMention } from './command-text.js';
import { runOwnerCommand } from './owner-commands.js';
import { answerPasswordRequest } from './password-request.js';

/**
 * Forward a DM from someone without access to the admin DM channel, so an owner sees who is asking.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ user?: string, text?: string, channel: string, ts: string }} event
 * @param {import('@slack/bolt').Logger} logger
 */
async function forwardDmToOwner(client, event, logger) {
  const adminChannel = config.adminDmChannel;
  if (!adminChannel || event.channel === adminChannel) return;
  try {
    const name = await resolveUserName(client, event.user);
    const text = event.text || '(no text)';
    // Shown as typed, secrets masked, so it can neither notify anyone nor plant a link
    const shown = mayHoldPassword(text) ? PASSWORD_TEXT : escapeSlack(maskSecrets(typedText(text)));
    await client.chat.postMessage({
      channel: adminChannel,
      text: `*${escapeSlack(name)}* replied in DM:\n${quote(shown)}`,
    });
  } catch (e) {
    logger.error(`Failed to forward DM to owner: ${errorText(e)}`);
  }
}

/**
 * Handle messages sent to Fenix via DM. Channel messages are handled only
 * when they @mention the bot, by the app_mention handler.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'message'>} args
 * @returns {Promise<void>}
 */
export async function handleMessage({ client, context, event, logger, say, sayStream, setStatus }) {
  // Skip edits, deletions and other subtypes; messages with files are handled
  if (!isUserMessage(event)) return;

  // Skip bot messages, including Fenix's own
  if (event.bot_id) return;

  // Only DMs are handled here. In channels and channel threads the bot replies only when @mentioned, even in threads
  // it is already part of: the app_mention handler covers those and resumes the thread's session. Slack never sends
  // app_mention for a DM, so a DM that mentions Fenix is answered here, its mention dropped.
  const isDm = event.channel_type === 'im';
  if (!isDm) return;

  const userId = event.user;
  const text = withoutOwnMention(event.text || '', context.botUserId);
  const threadTs = event.thread_ts || event.ts;

  // Everything below runs inside one try, so a failing command gets the error reply too
  try {
    // Owner commands run in code (owner-commands.js); for anyone else the text goes on to the agent
    const ran = await runOwnerCommand({
      client,
      event,
      botUserId: context.botUserId,
      botId: context.botId,
      logger,
      translateScope: null,
      reply: (answer) => say({ text: answer, thread_ts: threadTs }),
    });
    if (ran) return;

    // Saved passwords are answered in code for anyone, before the input guard and the agent; the message may hold
    // a password, so it is not forwarded either
    const answered = await answerPasswordRequest({
      client,
      event,
      botUserId: context.botUserId,
      teamId: context.teamId,
      logger,
      reply: (answer) => say({ ...answer, thread_ts: threadTs }),
    });
    if (answered) return;

    // Forward DMs from people without access to the admin DM channel (holiday readers ask about a shared calendar)
    if (!isAllowed(userId) && !isHolidayReader(userId)) {
      forwardDmToOwner(client, event, logger);
    }

    // Input guard + access gate: non-owners get a guard warning or the access-denied reply instead of the agent
    const gate = screenRequest(userId, text, logger, { dm: true });
    if (gate) {
      await say({ text: gate.reply, thread_ts: threadTs });
      return;
    }

    const files = /** @type {any} */ (event).files;
    // A forwarded message (Forward / Share message) is the question too, even with nothing typed
    const forwarded = forwardedMessages(event);
    if (!text && !files?.length && !forwarded.length) {
      await say({ text: BARE_MENTION_REPLY, thread_ts: threadTs });
      return;
    }

    const channelId = event.channel;
    const existingSessionId = sessionStore.getSession(channelId, threadTs, userId);

    // Add eyes reaction only to the first message of the conversation
    if (!existingSessionId) {
      await client.reactions.add({
        channel: channelId,
        timestamp: event.ts,
        name: 'eyes',
      });
    }

    const userName = await resolveUserName(client, userId);

    await replyWithAgent({
      text,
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
    logger.error(`Failed to handle message: ${errorText(e)}`);
    await say({ text: GENERIC_ERROR_MESSAGE, thread_ts: threadTs });
  }
}
