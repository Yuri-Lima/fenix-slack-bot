import { errorText } from '../../utils/helpers.js';
import { GENERIC_ERROR_MESSAGE, isAllowed, screenRequest } from '../../utils/input-guard.js';
import { mayHoldPassword } from '../../utils/password-request.js';
import { escapeSlack, resolveUserName } from '../../utils/slack.js';
import { contextText, filesOf, readThread } from '../../utils/slack-context.js';
import { clock, dayLabel } from '../../utils/time.js';
import { withUserTokenFallback } from '../../utils/user-token.js';
import { ASK_BLOCK, ASK_INPUT } from '../../views/ask-fenix-builder.js';
import { quote } from '../../views/blocks.js';
import { replyWithAgent } from '../reply-with-agent.js';

/** @typedef {import('../../views/ask-fenix-builder.js').AskSource} AskSource */

/** Shown when a question looks like it has a password typed in it. */
const PASSWORD_ERROR = 'This looks like it has a password in it. Ask without it.';

/**
 * Why Fenix could not read the message, for the asker.
 * @param {unknown} e
 */
const unreadable = (e) =>
  `:warning: I could not read that message (${errorText(e)}). Where I am not a member, as in a DM between two people, ` +
  'I read only with the Slack user token, and only for the person it belongs to.';

/**
 * The message the question is about, with its thread, quoted for the model: read with the bot token, or with
 * the user token when the bot cannot see the conversation and the token is the asker's own.
 * @param {import('@slack/web-api').WebClient} client
 * @param {AskSource} source
 * @param {string} userId - the asker
 * @param {import('@slack/bolt').Logger} logger
 * @returns {Promise<{ text: string, files: import('../../utils/slack.js').SlackFileInfo[], token?: string, link: string | null }>}
 */
async function askContext(client, { channelId, messageTs, threadTs }, userId, logger) {
  const { value: messages, token } = await withUserTokenFallback(
    client,
    (t) => readThread(client, channelId, threadTs || messageTs, { token: t }),
    logger,
    userId,
  );
  const link = await client.chat
    .getPermalink({ channel: channelId, message_ts: messageTs, ...(token && { token }) })
    .then((r) => r.permalink ?? null)
    .catch(() => null);
  const clicked = messages.find((m) => m.ts === messageTs);
  const sec = Number(messageTs);
  const author = clicked?.user ? await resolveUserName(client, clicked.user) : (clicked?.botName ?? 'someone');
  const heading =
    messages.length > 1
      ? `The thread the question is about (asked about the message by ${author}, ${dayLabel(sec)} ${clock(sec)})`
      : 'The message the question is about';
  // The clicked message's files first, then the thread's, newest first
  const others = messages.filter((m) => m !== clicked).reverse();
  return {
    text: await contextText(client, [{ heading, messages }]),
    files: [...(clicked ? filesOf(clicked) : []), ...others.flatMap(filesOf)],
    ...(token && { token }),
    link,
  };
}

/**
 * Handle the Ask Fenix modal: read the message and its thread, start a thread in the asker's DM with Fenix with
 * the question, and answer there with the agent, as if the question had been asked in that DM. Follow-ups in the
 * DM thread continue the same session. For owners and `allowedUserIds`, like the shortcut.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handleAskFenixModal({ ack, body, client, context, logger }) {
  const userId = body.user.id;
  const question = (body.view.state.values[ASK_BLOCK]?.[ASK_INPUT]?.value || '').trim();
  if (mayHoldPassword(question)) {
    await ack({ response_action: 'errors', errors: { [ASK_BLOCK]: PASSWORD_ERROR } });
    return;
  }
  await ack();
  if (!isAllowed(userId) || !question) return;

  /** @type {string | undefined} */
  let dm;
  /** @type {string | undefined} */
  let threadTs;
  try {
    dm = (await client.conversations.open({ users: userId })).channel?.id;
    if (!dm) return;
    const gate = screenRequest(userId, question, logger, { dm: true });
    if (gate) {
      await client.chat.postMessage({ channel: dm, text: gate.reply });
      return;
    }
    /** @type {AskSource} */
    const source = JSON.parse(body.view.private_metadata || '{}');
    let about;
    try {
      about = await askContext(client, source, userId, logger);
    } catch (e) {
      logger.warn(`Ask Fenix could not read the message: ${errorText(e)}`);
      await client.chat.postMessage({ channel: dm, text: unreadable(e) });
      return;
    }

    const what = about.link ? `<${about.link}|this message>` : 'a message';
    const root = await client.chat.postMessage({
      channel: dm,
      text: `:speech_balloon: *Ask Fenix* about ${what}:\n${quote(escapeSlack(question))}`,
    });
    threadTs = /** @type {string} */ (root.ts);
    const channel = dm;
    const thread = threadTs;
    await replyWithAgent({
      text: question,
      client,
      channelId: channel,
      threadTs: thread,
      messageTs: thread,
      userId,
      userName: await resolveUserName(client, userId),
      existingSessionId: null,
      botUserId: context.botUserId,
      setStatus: (/** @type {{ status: string, loading_messages?: string[] }} */ status) =>
        client.assistant.threads.setStatus({ channel_id: channel, thread_ts: thread, ...status }),
      sayStream: () =>
        client.chatStream({
          channel,
          thread_ts: thread,
          recipient_team_id: context.teamId ?? context.enterpriseId,
          recipient_user_id: userId,
        }),
      source: { text: about.text, files: about.files, ...(about.token && { token: about.token }) },
    });
  } catch (e) {
    logger.error(`Ask Fenix failed: ${errorText(e)}`);
    if (dm) {
      await client.chat
        .postMessage({ channel: dm, text: GENERIC_ERROR_MESSAGE, ...(threadTs && { thread_ts: threadTs }) })
        .catch(() => {});
    }
  }
}
