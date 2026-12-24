import { runFenixAgent } from '../agent/fenix.js';
import { slackSurface } from '../chat/slack.js';
import { sessionStore } from '../thread-context/index.js';
import { settle } from '../utils/helpers.js';
import { maskSecrets } from '../utils/mask-secrets.js';
import { MAX_FILES_PER_MESSAGE, readSlackFiles } from '../utils/slack.js';
import { promptContext } from '../utils/slack-context.js';
import { budgetNote } from '../utils/usage-budget.js';
import { formatUsageFooter } from '../utils/usage-report.js';
import { monthToDate } from '../utils/usage-store.js';
import { context } from '../views/blocks.js';
import { buildFeedbackBlocks } from '../views/feedback-builder.js';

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
 * @param {import('../utils/slack-context.js').ContextMessage[]} [opts.forwarded] - Messages forwarded in it
   (forwardedMessages()), quoted before the thread
 * @param {import('@slack/web-api').WebClient} opts.client
 * @param {string} opts.channelId
 * @param {string} opts.threadTs
 * @param {string} opts.messageTs
 * @param {string} opts.userId
 * @param {string} opts.userName
 * @param {string | null | undefined} opts.existingSessionId
 * @param {string} [opts.botUserId] - Fenix's own user ID, to tell its messages in the thread apart
 * @param {boolean} [opts.acknowledge] - React with :eyes: at once, for the question that starts a conversation
 * @param {Function} opts.setStatus
 * @param {Function} opts.sayStream
 * @param {Parameters<typeof readSlackFiles>[1]} [opts.files] - Files attached to the message; images, PDFs and text are read
 * @param {{ text: string, files: Parameters<typeof readSlackFiles>[1], token?: string }} [opts.source] - Messages from another
 *   conversation the question is about (the Ask Fenix shortcut), quoted with contextText(): put before the rest, their files
 *   read first after the question's own, downloaded with `token` when the user token read them
 *
 * The question goes to the model without its secrets (maskSecrets), and comes with what it needs from Slack (utils/slack-context.js): the thread messages the session has not
 * seen and the messages it links to, quoted, with their files read after the question's own, within
 * MAX_FILES_PER_MESSAGE in all.
 */
export async function replyWithAgent({
  text,
  forwarded = [],
  client,
  channelId,
  threadTs,
  messageTs,
  userId,
  userName,
  existingSessionId,
  botUserId,
  acknowledge = false,
  setStatus,
  sayStream,
  files = [],
  source,
}) {
  const surface = slackSurface({ client, channelId, threadTs, messageTs });
  // Signs that Fenix is on it: when Slack refuses one, the question is still answered
  if (acknowledge) void settle(surface.react('eyes'));
  await settle(Promise.resolve(setStatus({ status: 'Thinking…', loading_messages: LOADING_MESSAGES })));

  const known = sessionStore.getKnown(channelId, threadTs, userId);
  const [own, around] = await Promise.all([
    readSlackFiles(client, files),
    promptContext(client, { text, forwarded, channelId, threadTs, messageTs, userId, botUserId, ...known }),
  ]);
  // Quoted messages' files, within MAX_FILES_PER_MESSAGE in all: the source's first, then the thread's and links'
  /** @type {Awaited<ReturnType<typeof readSlackFiles>>[]} */
  const quoted = [];
  let room = MAX_FILES_PER_MESSAGE - own.attachments.length;
  /** @type {{ files?: Parameters<typeof readSlackFiles>[1], token?: string }[]} */
  const groups = [source ?? {}, { files: around.files }];
  for (const group of groups) {
    if (room <= 0 || !group.files?.length) continue;
    const read = await readSlackFiles(client, group.files.slice(0, room), { token: group.token });
    room -= read.attachments.length;
    quoted.push(read);
  }
  const attachments = [...own.attachments, ...quoted.flatMap((q) => q.attachments)];
  const skipped = [...own.skipped, ...quoted.flatMap((q) => q.skipped)];
  const cut = attachments.filter((a) => a.note).map((a) => `${a.name}: ${a.note}`);
  const quotedText = [source?.text, around.text].filter(Boolean).join('\n\n');
  const prompt = [
    quotedText,
    (text && maskSecrets(text)) ||
      (attachments.length || quotedText ? '(No text; see the attached files and messages.)' : ''),
    attachments.length > own.attachments.length
      ? `[Attached files, in order: ${attachments.map((a) => a.name).join(', ')}]`
      : '',
    cut.length ? `[Long files, cut to their end: ${cut.join('; ')}. Say so if it matters.]` : '',
    skipped.length ? `[Attachments you could not read: ${skipped.join('; ')}]` : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const deps = { surface, client, channelId, threadTs, messageTs, userId, userName };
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
