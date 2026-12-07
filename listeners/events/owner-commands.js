import { isOwner } from '../../utils/input-guard.js';
import { resolveUserName } from '../../utils/slack.js';
import { localDay } from '../../utils/time.js';
import { handleLimitCommand, parseLimitCommand } from './budget-limit-command.js';
import { commandText } from './command-text.js';
import { handleDeleteCommand, isDeleteCommand } from './delete-thread.js';
import { handleHolidayCommand, parseHolidayCommand } from './holiday-command.js';
import { handleConnectCommand, parseConnectCommand } from './mcp-connect-command.js';
import { parseTranslateCommand, runTranslateCommand } from './translate-command.js';
import { handleReportCommand, parseReportCommand } from './usage-report-command.js';

// The one path for the commands Fenix runs in code, without AI tokens, for owners: `delete` (its messages in a
// thread), `report [period]`, `limits` / `limit @name …`, `translate […]`, and `connect <code>` / `connections` for
// apps signing in to Fenix's tools, and `holidays` / `holiday …` / `sick …` for tracking one's own holidays. A mention and a DM run them the same way; for anyone who is not an owner the text is an ordinary message for the agent.

/**
 * @typedef {Object} CommandMessage
 * @property {string} channel
 * @property {string} ts
 * @property {string} [thread_ts]
 * @property {string} [user]
 * @property {string} [text]
 */

/**
 * Run the owner command a message is, if it is one.
 * @param {object} args
 * @param {import('@slack/web-api').WebClient} args.client
 * @param {CommandMessage} args.event
 * @param {string} [args.botUserId] - Fenix's user ID, whose mention is not part of the command
 * @param {string} [args.botId]
 * @param {import('@slack/bolt').Logger} args.logger
 * @param {{ channel: string, threadTs: string } | null} args.translateScope - the thread `translate` changes,
 *   or null in a DM, where it changes the person's own settings
 * @param {(text: string) => Promise<unknown>} args.reply - answers the owner only (ephemeral in a channel)
 * @returns {Promise<boolean>} true when the message was a command and it ran
 */
export async function runOwnerCommand({ client, event, botUserId, botId, logger, translateScope, reply }) {
  const userId = event.user ?? '';
  if (!isOwner(userId)) return false;
  const text = commandText(event.text || '', botUserId);
  const channel = event.channel;
  const threadTs = event.thread_ts || event.ts;

  if (isDeleteCommand(text)) {
    await handleDeleteCommand({ client, event, botUserId, botId, logger });
    return true;
  }
  const periodArg = parseReportCommand(text);
  if (periodArg !== null) {
    await handleReportCommand({ client, channel, threadTs, periodArg });
    return true;
  }
  const limit = parseLimitCommand(text);
  if (limit) {
    await handleLimitCommand({
      client,
      channel,
      threadTs,
      command: limit,
      actor: await resolveUserName(client, userId),
    });
    return true;
  }
  const connect = parseConnectCommand(text);
  if (connect) {
    await handleConnectCommand({ client, userId, command: connect, inDm: channel.startsWith('D'), reply });
    return true;
  }
  const holiday = parseHolidayCommand(text, localDay(new Date()));
  if (holiday) {
    const dm = channel.startsWith('D') ? { channel, threadTs: event.thread_ts } : null;
    await handleHolidayCommand({ client, userId, command: holiday, dm, reply });
    return true;
  }
  const translate = parseTranslateCommand(text);
  if (translate) {
    await reply(runTranslateCommand(userId, translate, translateScope));
    return true;
  }
  return false;
}
