import { DEFAULT_PRIORITY, DEFAULT_TYPE, ISSUE_TYPES, PRIORITIES } from '../../integrations/youtrack.js';
import { ACCESS_DENIED_MESSAGE, isAllowed } from '../../utils/input-guard.js';
import { fitMetadata, resolveUserName } from '../../utils/slack.js';
import { createTokenReader } from '../../utils/tokens.js';

/** @param {string} value */
const selectOption = (value) => ({ text: { type: 'plain_text', text: value }, value });

const getSlackUserToken = createTokenReader('SLACK_USER_TOKEN', '.slack_user_token');

/**
 * Fetch channel history, trying the bot token first, then a user token as fallback.
 */
async function fetchHistory(client, opts, logger) {
  try {
    return await client.conversations.history(opts);
  } catch (err) {
    if (err.data?.error === 'channel_not_found' || err.data?.error === 'not_in_channel') {
      const userToken = getSlackUserToken();
      if (userToken) {
        logger?.info('Bot token failed for history, retrying with user token');
        return await client.conversations.history({ ...opts, token: userToken });
      }
    }
    throw err;
  }
}

/**
 * Fetch thread replies, trying the bot token first, then a user token as fallback.
 */
async function fetchReplies(client, opts, logger) {
  try {
    return await client.conversations.replies(opts);
  } catch (err) {
    if (err.data?.error === 'channel_not_found' || err.data?.error === 'not_in_channel') {
      const userToken = getSlackUserToken();
      if (userToken) {
        logger?.info('Bot token failed for replies, retrying with user token');
        return await client.conversations.replies({ ...opts, token: userToken });
      }
    }
    throw err;
  }
}

/**
 * Gather context around the clicked message.
 * - If it's in a thread, fetch the whole thread.
 * - Otherwise, fetch recent consecutive messages from the same author.
 */
async function gatherContext(client, channelId, messageTs, threadTs, messageUser, logger) {
  const messages = [];

  if (threadTs) {
    try {
      const result = await fetchReplies(
        client,
        {
          channel: channelId,
          ts: threadTs,
          limit: 50,
        },
        logger,
      );
      for (const msg of result.messages || []) {
        if (msg.subtype) continue;
        const files = (msg.files || []).map((f) => ({
          name: f.name,
          mimetype: f.mimetype,
          url: f.url_private,
          size: f.size,
        }));
        messages.push({ user: msg.user, text: msg.text || '', ts: msg.ts, files });
      }
    } catch (err) {
      logger?.warn(`Failed to fetch thread replies: ${err.data?.error || err.message}`);
    }
  }

  if (messages.length === 0) {
    try {
      const [before, after] = await Promise.all([
        fetchHistory(client, { channel: channelId, latest: messageTs, inclusive: true, limit: 50 }, logger),
        fetchHistory(client, { channel: channelId, oldest: messageTs, inclusive: false, limit: 50 }, logger),
      ]);

      const allMessages = [...(before.messages || []).reverse(), ...(after.messages || []).reverse()];

      const clickedIdx = allMessages.findIndex((m) => m.ts === messageTs);
      if (clickedIdx === -1) return messages;

      let start = clickedIdx;
      for (let i = clickedIdx - 1; i >= 0; i--) {
        if (allMessages[i].subtype) break;
        if (allMessages[i].user === messageUser) {
          start = i;
        } else {
          break;
        }
      }

      let end = clickedIdx;
      for (let i = clickedIdx + 1; i < allMessages.length; i++) {
        if (allMessages[i].subtype) break;
        if (allMessages[i].user === messageUser) {
          end = i;
        } else {
          break;
        }
      }

      for (let i = start; i <= end; i++) {
        const msg = allMessages[i];
        if (!msg.subtype) {
          const files = (msg.files || []).map((f) => ({
            name: f.name,
            mimetype: f.mimetype,
            url: f.url_private,
            size: f.size,
          }));
          messages.push({ user: msg.user, text: msg.text || '', ts: msg.ts, files });
        }
      }
    } catch (err) {
      logger?.warn(`Failed to fetch channel history: ${err.data?.error || err.message}`);
    }
  }

  return messages;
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
    previewText = lines.map((l) => (l.length > 120 ? `${l.slice(0, 120)}...` : l)).join('\n');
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
      view_id: modalRes.view?.id,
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
    logger.error(`Failed to open YouTrack shortcut modal: ${e}`);
  }
}
