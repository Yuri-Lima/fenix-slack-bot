import {
  attachSlackFiles,
  issueUrl as buildIssueUrl,
  createIssue,
  DEFAULT_PRIORITY,
  DEFAULT_TYPE,
} from '../../integrations/youtrack.js';
import { errorText } from '../../utils/helpers.js';
import { isAllowed } from '../../utils/input-guard.js';
import { escapeSlack } from '../../utils/slack.js';
import { ticketContext } from '../shortcuts/youtrack-ticket.js';

/**
 * Handle the YouTrack ticket modal submission: gather the conversation again from the source the modal kept
 * (see `TicketSource`), create the ticket, upload the Slack files and post a confirmation in the original
 * channel. For owners and `allowedUserIds` only, like the shortcut.
 *
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs} args
 */
export async function handleYouTrackTicketModal({ ack, body, client, context, logger }) {
  await ack();
  if (!isAllowed(body.user.id)) return;

  try {
    const values = body.view.state.values;
    const summary = values.summary_block.summary_input.value || '';
    const type = values.type_block.type_select.selected_option?.value || DEFAULT_TYPE;
    const priority = values.priority_block.priority_select.selected_option?.value || DEFAULT_PRIORITY;
    const extra = values.extra_block?.extra_input?.value || '';

    /** @type {import('../shortcuts/youtrack-ticket.js').TicketSource} */
    const source = JSON.parse(body.view.private_metadata || '{}');
    const { channelId, messageTs } = source;
    const { authorName, files, fullText, token } = await ticketContext(client, source, body.user.id, logger);

    const description =
      `## Original message\n**From:** ${authorName}\n\n> ${fullText}` +
      (extra ? `\n\n## Additional context\n${extra}` : '');

    const issue = await createIssue({ summary, description, type, priority });
    const issueUrl = buildIssueUrl(issue.idReadable);

    // Copy the Slack files to the issue, downloaded with the token that read the conversation: the user token where
    // the bot is not (the asker's own), else the bot token Bolt uses for this request
    let uploadedCount = 0;
    const slackToken = token ?? context.botToken;
    if (files?.length && slackToken) {
      const { attached, skipped } = await attachSlackFiles(slackToken, issue.idReadable, files);
      uploadedCount = attached.length;
      for (const why of skipped) logger.warn(`Not attached to ${issue.idReadable}: ${why}`);
    }

    const userId = body.user.id;
    const attachNote = uploadedCount ? ` (${uploadedCount} attachment${uploadedCount > 1 ? 's' : ''})` : '';
    const confirmText = `<@${userId}> created YouTrack ticket *<${issueUrl}|${issue.idReadable}>*: ${escapeSlack(summary)}${attachNote}`;

    let posted = false;
    if (channelId && messageTs) {
      try {
        await client.chat.postMessage({
          channel: channelId,
          thread_ts: messageTs,
          text: confirmText,
        });
        posted = true;
      } catch {
        // bot can't post to this channel (e.g. DM between other users), fall through to DM
      }
    }

    if (!posted) {
      const dm = await client.conversations.open({ users: userId });
      const dmChannel = dm.channel?.id;
      if (dmChannel) {
        await client.chat.postMessage({
          channel: dmChannel,
          text: `Ticket created: *<${issueUrl}|${issue.idReadable}>* - ${escapeSlack(summary)}${attachNote}`,
        });
      }
    }
  } catch (e) {
    logger.error(`Failed to create YouTrack ticket from modal: ${errorText(e)}`);
    try {
      const dm = await client.conversations.open({ users: body.user.id });
      if (dm.channel?.id) {
        await client.chat.postMessage({
          channel: dm.channel.id,
          text: `:warning: Failed to create YouTrack ticket: ${errorText(e)}`,
        });
      }
    } catch {
      // last resort, already logged
    }
  }
}
