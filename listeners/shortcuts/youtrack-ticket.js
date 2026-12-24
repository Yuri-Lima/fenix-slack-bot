import { clip, errorText } from '../../utils/helpers.js';
import { ACCESS_DENIED_MESSAGE, isAllowedNow } from '../../utils/input-guard.js';
import { mayHoldPassword, PASSWORD_TEXT } from '../../utils/password-request.js';
import { fitMetadata, resolveUserName, slackFileRef } from '../../utils/slack.js';
import { contextMessage, filesOf, readThread } from '../../utils/slack-context.js';

/** @typedef {import('../../utils/slack-context.js').ContextMessage} ContextMessage */
import { withUserTokenFallback } from '../../utils/user-token.js';
import { ticketForm, ticketLoading, ticketNotice } from '../../views/youtrack-ticket-builder.js';

/**
 * Gather context around the clicked message.
 * - If it's in a thread, fetch the whole thread.
 * - Otherwise, fetch recent consecutive messages from the same author.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channelId
 * @param {string} messageTs
 * @param {string} threadTs
 * @param {string} messageUser
 * @param {string} askerId - who clicked the shortcut; the user token reads only for its owner
 * @param {import('@slack/bolt').Logger} logger
 * @returns {Promise<{ messages: ContextMessage[], token?: string }>} token: the user token, when it was the one that read
 */
async function gatherContext(client, channelId, messageTs, threadTs, messageUser, askerId, logger) {
  if (threadTs) {
    try {
      const { value: messages, token } = await withUserTokenFallback(
        client,
        (t) => readThread(client, channelId, threadTs, { token: t }),
        logger,
        askerId,
      );
      if (messages.length) return { messages, token };
    } catch (err) {
      logger.warn(`Failed to fetch thread replies: ${errorText(err)}`);
    }
  }

  try {
    /** @param {{ latest?: string, oldest?: string, inclusive: boolean }} range */
    const history = (range) =>
      withUserTokenFallback(
        client,
        (t) => client.conversations.history({ channel: channelId, limit: 50, token: t, ...range }),
        logger,
        askerId,
      );
    const [{ value: before, token }, { value: after }] = await Promise.all([
      history({ latest: messageTs, inclusive: true }),
      history({ oldest: messageTs, inclusive: false }),
    ]);
    /** @type {any[]} */
    const all = [...(before.messages || []).reverse(), ...(after.messages || []).reverse()];

    const clicked = all.findIndex((m) => m.ts === messageTs);
    if (clicked === -1) return { messages: [] };
    // The author's consecutive messages around the clicked one, stopping at anyone else or a system message
    const sameAuthor = (/** @type {number} */ i) => !all[i].subtype && all[i].user === messageUser;
    let start = clicked;
    while (start > 0 && sameAuthor(start - 1)) start--;
    let end = clicked;
    while (end < all.length - 1 && sameAuthor(end + 1)) end++;
    const messages = all
      .slice(start, end + 1)
      .map(contextMessage)
      .filter((m) => m !== null);
    return { messages, token };
  } catch (err) {
    logger.warn(`Failed to fetch channel history: ${errorText(err)}`);
    return { messages: [] };
  }
}

/** Room kept for the "From:" line above the quoted preview. */
const PREVIEW_MAX = 2800;

/**
 * Where a ticket's text comes from. It is all the modal keeps in `private_metadata`: the submit handler gathers
 * the messages again, so a long thread never has to fit Slack's 3000 characters.
 * @typedef {Object} TicketSource
 * @property {string} channelId
 * @property {string} messageTs - the message the shortcut was used on
 * @property {string} threadTs - its thread, or '' when it is not in one
 * @property {string} messageUser - its author's Slack ID
 * @property {string} messageText - its text, used when Fenix cannot read the conversation (cut to fit, see `cut`)
 * @property {true} [cut] - set by `fitMetadata()` when `messageText` was cut
 */

/**
 * Gather a ticket's conversation: the thread, or the author's consecutive messages around the one clicked; with the
 * user token only where the bot cannot read and the token is the asker's own. `token` is that user token when it was
 * the one that read, so the files are downloaded with it too.
 * @param {import('@slack/web-api').WebClient} client
 * @param {TicketSource} source
 * @param {string} askerId - who clicked the shortcut
 * @param {import('@slack/bolt').Logger} logger
 */
export async function ticketContext(client, source, askerId, logger) {
  const { channelId, messageTs, threadTs, messageUser } = source;
  const [authorName, { messages, token }] = await Promise.all([
    messageUser ? resolveUserName(client, messageUser) : '',
    gatherContext(client, channelId, messageTs, threadTs, messageUser, askerId, logger),
  ]);
  const files = messages.flatMap((m) => filesOf(m).map(slackFileRef)).filter((f) => f.url);
  /** A message's text with the messages forwarded in it quoted under it. @param {ContextMessage} m */
  const said = async (m) => {
    const forwards = await Promise.all(
      (m.forwarded ?? []).map(async (f) => {
        const by = f.user ? await resolveUserName(client, f.user) : (f.botName ?? 'an app');
        return `\n  > forwarded from ${by}: ${f.text.replace(/\n/g, '\n  > ')}`;
      }),
    );
    return `${m.text}${forwards.join('')}`;
  };
  /** @param {import('../../utils/slack.js').SlackFileInfo[]} list */
  const fileNames = (list) => list.map((f) => slackFileRef(f).name).join(', ');

  let fullText;
  let previewText;
  if (messages.length > 1) {
    const names = await Promise.all(
      messages.map((m) => (m.user ? resolveUserName(client, m.user) : (m.botName ?? 'an app'))),
    );
    const texts = await Promise.all(messages.map(said));
    const lines = messages.map((m, i) => {
      const listed = filesOf(m);
      return `**${names[i]}:** ${texts[i]}${listed.length ? `\n  [attachments: ${fileNames(listed)}]` : ''}`;
    });
    fullText = lines.join('\n\n');
    previewText = lines.map((l) => clip(l, 120)).join('\n');
  } else {
    const text = messages[0] ? await said(messages[0]) : source.messageText;
    const cutNote = !messages.length && source.cut ? '\n\n_(message cut to fit Slack)_' : '';
    const listed = messages[0] ? filesOf(messages[0]) : [];
    fullText = `${text}${listed.length ? `\n  [attachments: ${fileNames(listed)}]` : ''}${cutNote}`;
    previewText = fullText;
  }
  previewText = clip(previewText, PREVIEW_MAX);
  return { authorName, messageCount: messages.length, files, fullText, previewText, token };
}

/**
 * Handle the "Create YouTrack Ticket" message shortcut: gather the conversation around the message (its thread,
 * or the author's consecutive messages) and show a modal with it. For owners and `allowedUserIds` only.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackShortcutMiddlewareArgs} args
 */
export async function handleYouTrackShortcut({ ack, shortcut, client, logger }) {
  await ack();

  try {
    const sc = /** @type {any} */ (shortcut);
    if (!isAllowedNow(sc.user?.id)) {
      await client.views.open({ trigger_id: sc.trigger_id, view: ticketNotice(ACCESS_DENIED_MESSAGE) });
      return;
    }

    /** @type {TicketSource} */
    const source = fitMetadata(
      {
        channelId: sc.channel?.id || '',
        messageTs: sc.message?.ts || '',
        threadTs: sc.message?.thread_ts || '',
        messageUser: sc.message?.user || '',
        messageText: mayHoldPassword(sc.message?.text || '') ? PASSWORD_TEXT : sc.message?.text || '',
      },
      'messageText',
    );

    // Open a loading modal immediately to beat the 3s trigger_id expiry
    const modalRes = await client.views.open({ trigger_id: sc.trigger_id, view: ticketLoading() });

    const { authorName, messageCount, files, previewText } = await ticketContext(client, source, sc.user.id, logger);

    // Update the loading modal with the real form
    await client.views.update({
      view_id: /** @type {string} */ (modalRes.view?.id),
      view: ticketForm({ authorName, messageCount, fileCount: files.length, previewText }, JSON.stringify(source)),
    });
  } catch (e) {
    logger.error(`Failed to open YouTrack shortcut modal: ${errorText(e)}`);
  }
}
