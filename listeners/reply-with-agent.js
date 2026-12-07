import { runFenixAgent } from '../agent/fenix.js';
import { sessionStore } from '../thread-context/index.js';
import { maskSecrets } from '../utils/mask-secrets.js';
import { MAX_FILES_PER_MESSAGE, readSlackFiles } from '../utils/slack.js';
import { promptContext } from '../utils/slack-context.js';
import { budgetNote } from '../utils/usage-budget.js';
import { formatUsageFooter } from '../utils/usage-report.js';
import { monthToDate } from '../utils/usage-store.js';
import { context } from './views/blocks.js';
import { buildFeedbackBlocks } from './views/feedback-builder.js';

const LOADING_MESSAGES = [
  'Teaching the hamsters to type faster…',
  'Untangling the internet cables…',
  'Consulting the office goldfish…',
  'Polishing up the response just for you…',
  'Convincing the AI to stop overthinking…',
];

/**
 * Shared agent-reply pipeline used by both message and app_mention handlers.
 * Sets the loading status, runs the agent, saves the session, and streams the reply.
 *
 * @param {Object} opts
 * @param {string} opts.text - The user's message text
 * @param {import('@slack/web-api').WebClient} opts.client
 * @param {string} opts.channelId
 * @param {string} opts.threadTs
 * @param {string} opts.messageTs
 * @param {string} opts.userId
 * @param {string} opts.userName
 * @param {string | null | undefined} opts.existingSessionId
 * @param {string} [opts.botUserId] - Fenix's own user ID, to tell its messages in the thread apart
 * @param {Function} opts.setStatus
 * @param {Function} opts.sayStream
 * @param {Parameters<typeof readSlackFiles>[1]} [opts.files] - Files attached to the message; images, PDFs and text are read
 *
 * The question goes to the model without its secrets (maskSecrets), and comes with what it needs from Slack (utils/slack-context.js): the thread messages the session has not
 * seen and the messages it links to, quoted, with their files read after the question's own, within
 * MAX_FILES_PER_MESSAGE in all.
 */
export async function replyWithAgent({
  text,
  client,
  channelId,
  threadTs,
  messageTs,
  userId,
  userName,
  existingSessionId,
  botUserId,
  setStatus,
  sayStream,
  files = [],
}) {
  await setStatus({ status: 'Thinking…', loading_messages: LOADING_MESSAGES });

  const known = sessionStore.getKnown(channelId, threadTs, userId);
  const [own, around] = await Promise.all([
    readSlackFiles(client, files),
    promptContext(client, { text, channelId, threadTs, messageTs, userId, botUserId, ...known }),
  ]);
  const room = MAX_FILES_PER_MESSAGE - own.attachments.length;
  const quotedFiles = room > 0 ? await readSlackFiles(client, around.files.slice(0, room)) : null;
  const attachments = [...own.attachments, ...(quotedFiles?.attachments ?? [])];
  const skipped = [...own.skipped, ...(quotedFiles?.skipped ?? [])];
  const cut = attachments.filter((a) => a.note).map((a) => `${a.name}: ${a.note}`);
  const prompt = [
    around.text,
    (text && maskSecrets(text)) ||
      (attachments.length || around.text ? '(No text; see the attached files and messages.)' : ''),
    quotedFiles?.attachments.length ? `[Attached files, in order: ${attachments.map((a) => a.name).join(', ')}]` : '',
    cut.length ? `[Long files, cut to their end: ${cut.join('; ')}. Say so if it matters.]` : '',
    skipped.length ? `[Attachments you could not read: ${skipped.join('; ')}]` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const deps = { client, channelId, threadTs, messageTs, userId, userName };
  const {
    responseText,
    sessionId: newSessionId,
    usage,
    threadTotals,
  } = await runFenixAgent(prompt, existingSessionId ?? undefined, deps, {
    attachments,
    threadTotals: existingSessionId ? sessionStore.getTotals(channelId, threadTs, userId) : null,
  });

  if (newSessionId) {
    sessionStore.setSession(channelId, threadTs, userId, newSessionId, threadTotals, messageTs);
  } else if (usage.error === 'error_during_execution') {
    sessionStore.dropSession(channelId, threadTs, userId);
  }

  const streamer = sayStream();
  await streamer.append({ markdown_text: responseText });
  // Model, tokens and cost of this reply, the month so far, and what is left of a nearly used budget;
  // nothing for runs that were refused (busy, or over a budget)
  const refused = usage.outcome === 'busy' || usage.outcome === 'budget';
  const footerText = [formatUsageFooter(usage, monthToDate()), budgetNote(userId, threadTotals?.costUsd ?? 0)]
    .filter(Boolean)
    .join('  ·  ');
  /** @type {import('@slack/types').KnownBlock[]} */
  const footer = refused ? [] : [context(footerText)];
  const posted = await streamer.stop({ blocks: [...footer, ...buildFeedbackBlocks()] });
  if (newSessionId && posted?.ts) sessionStore.addReply(channelId, threadTs, userId, posted.ts);
}
