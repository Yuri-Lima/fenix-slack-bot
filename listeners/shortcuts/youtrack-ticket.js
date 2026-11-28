import { DEFAULT_PRIORITY, DEFAULT_TYPE, ISSUE_TYPES, PRIORITIES } from '../../integrations/youtrack.js';
import { clip, errorText } from '../../utils/helpers.js';
import { ACCESS_DENIED_MESSAGE, isAllowed } from '../../utils/input-guard.js';
import { fitMetadata, resolveUserName, slackFileRef } from '../../utils/slack.js';
import { createTokenReader } from '../../utils/tokens.js';

/** @param {string} value */
const selectOption = (value) => ({ text: { type: /** @type {const} */ ('plain_text'), text: value }, value });

const getSlackUserToken = createTokenReader('SLACK_USER_TOKEN', '.slack_user_token');

/** Slack errors that mean the bot cannot read a conversation that a person's token may read. */
const NO_BOT_ACCESS = new Set(['channel_not_found', 'not_in_channel']);

/**
 * Run a Slack read with the bot token, and once more with the user token (SLACK_USER_TOKEN) when the bot cannot
 * see the conversation.
 * @template T
 * @param {(token?: string) => Promise<T>} read - the call, given the token to use (none means the bot's)
 * @param {import('@slack/bolt').Logger} logger
 * @returns {Promise<T>}
 */
async function withUserTokenFallback(read, logger) {
  try {
    return await read();
  } catch (err) {
    const userToken = getSlackUserToken();
    if (!userToken || !NO_BOT_ACCESS.has(errorText(err))) throw err;
    logger.info('Bot token cannot read the conversation, retrying with the user token');
    return await read(userToken);
  }
}

/** @typedef {{ user?: string, text?: string, ts?: string, subtype?: string, files?: import('../../utils/slack.js').SlackFileInfo[] }} SlackMessage */
/** @typedef {{ user: string | undefined, text: string, ts: string | undefined, files: import('../../utils/slack.js').SlackFileRef[] }} TicketMessage */

/**
 * A Slack message as the ticket keeps it: files without a download link are left out.
 * @param {SlackMessage} msg
 * @returns {TicketMessage}
 */
const ticketMessage = (msg) => ({
  user: msg.user,
  text: msg.text || '',
  ts: msg.ts,
  files: (msg.files || []).map(slackFileRef).filter((f) => f.url),
});

/**
 * Gather context around the clicked message.
 * - If it's in a thread, fetch the whole thread.
 * - Otherwise, fetch recent consecutive messages from the same author.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channelId
 * @param {string} messageTs
 * @param {string} threadTs
 * @param {string} messageUser
 * @param {import('@slack/bolt').Logger} logger
 * @returns {Promise<TicketMessage[]>}
 */
async function gatherContext(client, channelId, messageTs, threadTs, messageUser, logger) {
  if (threadTs) {
    try {
      const result = await withUserTokenFallback(
        (token) => client.conversations.replies({ channel: channelId, ts: threadTs, limit: 50, token }),
        logger,
      );
      const messages = /** @type {SlackMessage[]} */ (result.messages || [])
        .filter((m) => !m.subtype)
        .map(ticketMessage);
      if (messages.length) return messages;
    } catch (err) {
      logger.warn(`Failed to fetch thread replies: ${errorText(err)}`);
    }
  }

  try {
    /** @param {{ latest?: string, oldest?: string, inclusive: boolean }} range */
    const history = (range) =>
      withUserTokenFallback(
        (token) => client.conversations.history({ channel: channelId, limit: 50, token, ...range }),
        logger,
      );
    const [before, after] = await Promise.all([
      history({ latest: messageTs, inclusive: true }),
      history({ oldest: messageTs, inclusive: false }),
    ]);
    /** @type {SlackMessage[]} */
    const all = [...(before.messages || []).reverse(), ...(after.messages || []).reverse()];

    const clicked = all.findIndex((m) => m.ts === messageTs);
    if (clicked === -1) return [];
    // The author's consecutive messages around the clicked one, stopping at anyone else or a system message
    const sameAuthor = (/** @type {number} */ i) => !all[i].subtype && all[i].user === messageUser;
    let start = clicked;
    while (start > 0 && sameAuthor(start - 1)) start--;
    let end = clicked;
    while (end < all.length - 1 && sameAuthor(end + 1)) end++;
    return all
      .slice(start, end + 1)
      .filter((m) => !m.subtype)
      .map(ticketMessage);
  } catch (err) {
    logger.warn(`Failed to fetch channel history: ${errorText(err)}`);
    return [];
  }
}

/** Characters Slack allows in a section's text. */
const SECTION_MAX = 3000;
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
 * Gather a ticket's conversation: the thread, or the author's consecutive messages around the one clicked.
 * @param {import('@slack/web-api').WebClient} client
 * @param {TicketSource} source
 * @param {import('@slack/bolt').Logger} logger
 */
export async function ticketContext(client, source, logger) {
  const { channelId, messageTs, threadTs, messageUser } = source;
  const [authorName, messages] = await Promise.all([
    messageUser ? resolveUserName(client, messageUser) : '',
    gatherContext(client, channelId, messageTs, threadTs, messageUser, logger),
  ]);
  const files = messages.flatMap((m) => m.files);
  /** @param {{ name: string }[]} list */
  const fileNames = (list) => list.map((f) => f.name).join(', ');

  let fullText;
  let previewText;
  if (messages.length > 1) {
    const names = await Promise.all(messages.map((m) => resolveUserName(client, m.user)));
    const lines = messages.map(
      (m, i) => `**${names[i]}:** ${m.text}${m.files.length ? `\n  [attachments: ${fileNames(m.files)}]` : ''}`,
    );
    fullText = lines.join('\n\n');
    previewText = lines.map((l) => clip(l, 120)).join('\n');
  } else {
    const text = messages[0]?.text ?? source.messageText;
    const cutNote = !messages.length && source.cut ? '\n\n_(message cut to fit Slack)_' : '';
    fullText = `${text}${files.length ? `\n  [attachments: ${fileNames(files)}]` : ''}${cutNote}`;
    previewText = fullText;
  }
  if (previewText.length > PREVIEW_MAX) previewText = `${previewText.slice(0, PREVIEW_MAX)}\n...`;
  return { authorName, messageCount: messages.length, files, fullText, previewText };
}

/** @param {string} text */
const notice = (text) => ({
  type: /** @type {const} */ ('modal'),
  title: { type: /** @type {const} */ ('plain_text'), text: 'Create YouTrack Ticket' },
  close: { type: /** @type {const} */ ('plain_text'), text: 'Close' },
  blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
});

/**
 * Handle the "Create YouTrack Ticket" message shortcut: gather the conversation around the message (its thread,
 * or the author's consecutive messages) and show a modal with it. For owners and `allowedUserIds` only.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackShortcutMiddlewareArgs} args
 */
export async function handleYouTrackShortcut({ ack, shortcut, client, logger }) {
  await ack();

  try {
    const sc = /** @type {any} */ (shortcut);
    if (!isAllowed(sc.user?.id)) {
      await client.views.open({ trigger_id: sc.trigger_id, view: notice(ACCESS_DENIED_MESSAGE) });
      return;
    }

    /** @type {TicketSource} */
    const source = fitMetadata(
      {
        channelId: sc.channel?.id || '',
        messageTs: sc.message?.ts || '',
        threadTs: sc.message?.thread_ts || '',
        messageUser: sc.message?.user || '',
        messageText: sc.message?.text || '',
      },
      'messageText',
    );

    // Open a loading modal immediately to beat the 3s trigger_id expiry
    const modalRes = await client.views.open({
      trigger_id: sc.trigger_id,
      view: {
        ...notice(':hourglass_flowing_sand: Gathering context...'),
        callback_id: 'youtrack_ticket_modal_loading',
      },
    });

    const { authorName, messageCount, files, previewText } = await ticketContext(client, source, logger);
    const msgCount = messageCount > 1 ? ` (${messageCount} messages)` : '';
    const fileCount = files.length ? ` + ${files.length} file${files.length > 1 ? 's' : ''}` : '';
    let preview = `*From:* ${authorName}${msgCount}${fileCount}\n\n> ${previewText.split('\n').join('\n> ')}`;
    if (preview.length > SECTION_MAX) preview = `${preview.slice(0, SECTION_MAX - 4)}\n...`;

    // Update the loading modal with the real form
    await client.views.update({
      view_id: /** @type {string} */ (modalRes.view?.id),
      view: {
        type: 'modal',
        callback_id: 'youtrack_ticket_modal',
        private_metadata: JSON.stringify(source),
        title: { type: 'plain_text', text: 'Create YouTrack Ticket' },
        submit: { type: 'plain_text', text: 'Create Ticket' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: preview } },
          { type: 'divider' },
          {
            type: 'input',
            block_id: 'summary_block',
            element: {
              type: 'plain_text_input',
              action_id: 'summary_input',
              placeholder: { type: 'plain_text', text: 'Ticket title/summary' },
            },
            label: { type: 'plain_text', text: 'Summary' },
          },
          {
            type: 'input',
            block_id: 'type_block',
            element: {
              type: 'static_select',
              action_id: 'type_select',
              initial_option: selectOption(DEFAULT_TYPE),
              options: ISSUE_TYPES.map(selectOption),
            },
            label: { type: 'plain_text', text: 'Type' },
          },
          {
            type: 'input',
            block_id: 'priority_block',
            element: {
              type: 'static_select',
              action_id: 'priority_select',
              initial_option: selectOption(DEFAULT_PRIORITY),
              options: PRIORITIES.map(selectOption),
            },
            label: { type: 'plain_text', text: 'Priority' },
          },
          {
            type: 'input',
            block_id: 'extra_block',
            optional: true,
            element: {
              type: 'plain_text_input',
              action_id: 'extra_input',
              multiline: true,
              placeholder: { type: 'plain_text', text: 'Additional context (optional)' },
            },
            label: { type: 'plain_text', text: 'Extra Notes' },
          },
        ],
      },
    });
  } catch (e) {
    logger.error(`Failed to open YouTrack shortcut modal: ${errorText(e)}`);
  }
}
