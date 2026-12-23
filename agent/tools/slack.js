import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { config } from '../../config.js';
import { cachedFor } from '../../utils/cache.js';
import { errorText, settle, textResult, toolError } from '../../utils/helpers.js';
import { displayName, slackList, USER_ID_RE, uploadFileToSlack } from '../../utils/slack.js';
import { findMessage, parseMessageLink } from '../../utils/slack-context.js';
import { clock, dayLabel, nowSec } from '../../utils/time.js';

/** Longest message accepted; Slack truncates the display of longer text. */
const MAX_MESSAGE_CHARS = 4000;
/** Longest name or search text accepted: Slack's longest channel name is 80 characters. */
const MAX_QUERY_CHARS = 200;
/** How long the channel and member directories are reused before asking Slack again. */
const DIRECTORY_TTL_MS = 10 * 60_000;
/** Slack conversation and user IDs: C (channel), G (private group), D (DM), U/W (user). */
const SLACK_ID = /^[CGDUW][A-Z0-9]{6,}$/;
/** Message timestamp, as in a ts field. */
const MESSAGE_TS = /^\d{10}\.\d{6}$/;

/**
 * Parse a thread reference: a message ts, or a Slack message link (parsed by parseMessageLink()). A link to a reply
 * gives its parent, the thread Slack needs to post in.
 * @param {string} ref
 * @returns {{ ts: string, channel?: string } | null}
 */
export function parseThreadRef(ref) {
  const value = ref.trim();
  if (MESSAGE_TS.test(value)) return { ts: value };
  const link = parseMessageLink(value);
  return link && { channel: link.channel, ts: link.threadTs ?? link.ts };
}

/**
 * Fenix's own Slack identity, so messages name the right bot (its display name may differ from "Fenix").
 * @typedef {{ userId: string, handle: string, name: string }} BotIdentity
 */

/**
 * How to invite Fenix, naming the exact bot user.
 * @param {BotIdentity | null} bot
 * @returns {string}
 */
const inviteHint = (bot) => (bot ? `/invite @${bot.handle} (the bot shown as "${bot.name}")` : '/invite @Fenix');

/** What Fenix can see and where it can post, for the model. */
const CHANNEL_RULES =
  'Fenix sees every public channel and can post in all of them without being invited; ' +
  'private channels only show up once Fenix is a member.';

/**
 * Levenshtein distance, for suggesting channel names close to a mistyped one.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/**
 * Slack error codes explained for the model.
 * @param {string} code
 * @param {string} target
 * @param {BotIdentity | null} bot
 * @returns {string}
 */
function explainSlackError(code, target, bot) {
  switch (code) {
    case 'not_in_channel':
      return `${target} is private and Fenix is not a member. Invite it with ${inviteHint(bot)}, then try again.`;
    case 'channel_not_found':
      return `Slack cannot find ${target}. ${CHANNEL_RULES} If it is private, invite Fenix with ${inviteHint(bot)}.`;
    case 'is_archived':
      return `${target} is archived.`;
    case 'message_not_found':
      return 'That message does not exist any more.';
    case 'cant_update_message':
    case 'block_mismatch':
      return 'Slack only lets Fenix edit plain messages Fenix posted itself; it cannot edit this one.';
    case 'edit_window_closed':
      return "This workspace's settings no longer allow editing a message this old.";
    case 'thread_not_found':
      return 'That thread does not exist in this channel.';
    default:
      return `Slack refused the message (${code}).`;
  }
}

/**
 * A channel Fenix can see.
 * @typedef {{ id: string, name: string, isPrivate: boolean, isMember: boolean }} ChannelInfo
 */

/**
 * @typedef {object} SlackDirectory
 * @property {() => Promise<ChannelInfo[]>} channels - every channel Fenix can see (public, plus private ones it is in)
 * @property {(name: string) => Promise<ChannelInfo | undefined>} channelByName - by name, with or without #
 * @property {(name: string) => Promise<string[]>} similarChannels - up to 3 names close to a mistyped one
 * @property {() => Promise<any[]>} members - active people in the workspace (no bots, no deactivated accounts)
 * @property {(name: string) => Promise<any[]>} findMembers - people whose handle, display or real name equals `name`
 * @property {() => Promise<BotIdentity | null>} bot - Fenix's own Slack user
 */

/** @type {WeakMap<object, SlackDirectory>} one directory per Slack client */
const directories = new WeakMap();

/**
 * The workspace directory for a Slack client, shared by everything in the process (the Slack tools, the MCP
 * Send button), so channels and people are fetched once per DIRECTORY_TTL_MS.
 * @param {import('@slack/web-api').WebClient} client
 * @returns {SlackDirectory}
 */
export function slackDirectory(client) {
  let directory = directories.get(client);
  if (!directory) {
    directory = createSlackDirectory(client);
    directories.set(client, directory);
  }
  return directory;
}

/**
 * Workspace channels and people, cached for DIRECTORY_TTL_MS. Use slackDirectory(); a new directory (tests)
 * starts with nothing cached.
 * @param {import('@slack/web-api').WebClient} client
 * @returns {SlackDirectory}
 */
export function createSlackDirectory(client) {
  const channels = cachedFor(DIRECTORY_TTL_MS, async () => {
    /** @type {ChannelInfo[]} */
    const found = [];
    const list = slackList(
      (a) => client.conversations.list(a),
      { types: 'public_channel,private_channel', exclude_archived: true, limit: 1000 },
      'channels',
    );
    for await (const c of list) {
      if (c.name && c.id) found.push({ id: c.id, name: c.name, isPrivate: !!c.is_private, isMember: !!c.is_member });
    }
    return found;
  });

  /** @param {string} name */
  async function channelByName(name) {
    const wanted = name.replace(/^#/, '').toLowerCase();
    return (await channels()).find((c) => c.name.toLowerCase() === wanted);
  }

  /** @param {string} name */
  async function similarChannels(name) {
    const wanted = name.replace(/^#/, '').toLowerCase().slice(0, MAX_QUERY_CHARS);
    return (await channels())
      .map((c) => ({ name: c.name, score: editDistance(wanted, c.name.toLowerCase()) }))
      .filter(
        (c) =>
          c.score <= 2 || (wanted.length >= 3 && (c.name.includes(wanted) || wanted.includes(c.name.toLowerCase()))),
      )
      .sort((a, b) => a.score - b.score)
      .slice(0, 3)
      .map((c) => `#${c.name}`);
  }

  // Re-read every DIRECTORY_TTL_MS, so a rename in Slack shows up
  const identity = cachedFor(DIRECTORY_TTL_MS, async () => {
    const auth = await client.auth.test();
    const info = await client.users.info({ user: /** @type {string} */ (auth.user_id) });
    const handle = info.user?.name || auth.user || 'fenix';
    return { userId: /** @type {string} */ (auth.user_id), handle, name: info.user?.real_name || handle };
  });
  /** @returns {Promise<BotIdentity | null>} */
  const bot = () => settle(identity());

  const members = cachedFor(DIRECTORY_TTL_MS, async () => {
    /** @type {any[]} */
    const found = [];
    for await (const m of slackList((a) => client.users.list(a), { limit: 1000 }, 'members')) {
      if (!m.deleted && !m.is_bot && m.id !== 'USLACKBOT') found.push(m);
    }
    return found;
  });

  /** @param {string} name */
  async function findMembers(name) {
    const wanted = name.toLowerCase();
    return (await members()).filter((m) =>
      [m.name, m.profile?.display_name, m.profile?.real_name, m.real_name].some((n) => n?.toLowerCase() === wanted),
    );
  }

  return { channels, channelByName, similarChannels, members, findMembers, bot };
}

/**
 * Read-only tool listing the channels Fenix can post in, and whether it needs an invite.
 * @param {SlackDirectory} directory
 */
export function createSlackChannelsTool(directory) {
  return tool(
    'slack_channels',
    'List the Slack channels Fenix can post in: every public channel (no invite needed) and the private channels ' +
      'it is a member of, with their IDs. Use it to find the exact channel name before posting, or to check whether ' +
      'Fenix needs to be invited somewhere.',
    {
      query: z
        .string()
        .max(MAX_QUERY_CHARS)
        .optional()
        .describe('Only channels whose name contains this text. Leave out to list all.'),
    },
    async ({ query }) => {
      try {
        const wanted = (query || '').trim().replace(/^#/, '').toLowerCase();
        const list = (await directory.channels())
          .filter((c) => !wanted || c.name.toLowerCase().includes(wanted))
          .sort((a, b) => a.name.localeCompare(b.name));
        const bot = await directory.bot();
        const footer =
          `\n${CHANNEL_RULES} Fenix posts as "${bot?.name || 'Fenix'}"` +
          `${bot ? ` (@${bot.handle})` : ''}. To post in another private channel, invite it with ${inviteHint(bot)}.`;
        if (!list.length) {
          const close = wanted ? await directory.similarChannels(wanted) : [];
          const hint = close.length ? ` Did you mean ${close.join(', ')}?` : '';
          return textResult(`No channel matches "${query}".${hint}${footer}`);
        }
        const lines = list.map((c) => {
          const access = c.isPrivate
            ? 'private · Fenix is a member'
            : `public · ${c.isMember ? 'Fenix is a member' : 'Fenix can post without an invite'}`;
          return `• #${c.name} (${c.id}): ${access}`;
        });
        return textResult(`${list.length} channel${list.length === 1 ? '' : 's'}:\n${lines.join('\n')}${footer}`);
      } catch (e) {
        return toolError('Could not list Slack channels', e);
      }
    },
  );
}

/** Most people slack_users looks up presence for (one Slack call each). */
const MAX_PRESENCE_LOOKUPS = 25;

/**
 * Read-only tool listing the people Fenix can message, with what Slack knows
 * about their availability: active/away, custom status (vacation, sick, focus...)
 * and when it clears, huddles, and their local time.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackDirectory} [directory] - shared with slack_send_message; a private one by default
 */
export function createSlackUsersTool(client, directory = slackDirectory(client)) {
  return tool(
    'slack_users',
    'List the people in the Slack workspace that Fenix can message, with their handle, user ID, title, ' +
      'whether they are active or away, their status (vacation, sick, focus...) and until when, huddles, and their ' +
      'local time. Use it before DMing someone, to pick the right person and check they are around.',
    {
      query: z
        .string()
        .max(MAX_QUERY_CHARS)
        .optional()
        .describe('Only people whose name, handle or title contains this text. Leave out to list everyone.'),
    },
    async ({ query }) => {
      try {
        const wanted = (query || '').trim().toLowerCase().replace(/^@/, '');
        const people = (await directory.members())
          .filter(
            (m) =>
              !wanted ||
              [m.name, m.real_name, m.profile?.display_name, m.profile?.title].some((v) =>
                v?.toLowerCase().includes(wanted),
              ),
          )
          .sort((a, b) => personName(a).localeCompare(personName(b)));
        if (!people.length) return textResult(query ? `Nobody matches "${query}".` : 'No people found.');

        const withPresence = people.length <= MAX_PRESENCE_LOOKUPS;
        const presence = withPresence
          ? await Promise.all(
              people.map((m) =>
                client.users
                  .getPresence({ user: m.id })
                  .then((r) => r.presence)
                  .catch(() => undefined),
              ),
            )
          : [];
        const lines = people.map((m, i) => {
          const local = m.tz ? `${clock(nowSec(), { timeZone: m.tz })} local (${m.tz})` : '';
          const facts = [
            presence[i],
            describeStatus(m),
            local,
            m.is_restricted ? 'guest' : '',
            m.id === config.ownerIds[0] ? "bot owner, 'me'" : '',
          ].filter(Boolean);
          const title = m.profile?.title ? `, ${m.profile.title}` : '';
          return `• ${personName(m)} (@${m.name}, ${m.id}${title}): ${facts.join(' · ')}`;
        });
        const note = withPresence
          ? ''
          : `\nActive/away is shown only for ${MAX_PRESENCE_LOOKUPS} people or fewer; narrow the query.`;
        return textResult(`${people.length} ${people.length === 1 ? 'person' : 'people'}:\n${lines.join('\n')}${note}`);
      } catch (e) {
        return toolError('Could not list Slack users', e);
      }
    },
  );
}

/** @param {any} member @returns {string} */
const personName = (member) => displayName(member) || '';

/**
 * A person's Slack status in words: custom status (with when it clears) and huddle.
 * Empty when they have none.
 * @param {any} member - users.list member
 * @returns {string}
 */
export function describeStatus(member) {
  const p = member.profile || {};
  const parts = [];
  if (p.status_text || p.status_emoji) {
    const until = p.status_expiration
      ? ` until ${dayLabel(p.status_expiration, { timeZone: member.tz || config.timeZone })}, ${clock(p.status_expiration, { timeZone: member.tz || config.timeZone })}`
      : '';
    parts.push(`status ${[p.status_emoji, p.status_text].filter(Boolean).join(' ')}${until}`);
  }
  if (p.huddle_state === 'in_a_huddle') parts.push('in a huddle');
  return parts.join(', ');
}

/**
 * Where a message goes, resolved from the tool arguments; `editTs` is the message to change instead of posting one,
 * and `before` its text, when it could be read.
 * @typedef {{ channel: string, threadTs?: string, where: string, editTs?: string, before?: string }} SendTarget
 */

/**
 * A file to post with the message (image, video, PDF or text): a file on disk (an upload), plus how to let it go.
 * @typedef {import('../../utils/slack.js').SlackFile & { kind: import('../../mcp/uploads.js').FileKind, release: () => void }} SendAttachment
 */

/**
 * Resolve slack_send_message arguments (`to`, `thread`) to a target, or explain what is wrong.
 * @param {SlackDirectory} directory
 * @param {{ to?: string, thread?: string }} args
 * @returns {Promise<SendTarget | { error: string }>}
 */
async function resolveSendTarget(directory, { to, thread }) {
  const threadRef = thread ? parseThreadRef(thread) : null;
  if (thread && !threadRef) return { error: `"${thread}" is not a Slack message link or ts.` };
  if (!to && !threadRef?.channel) return { error: 'Say where to post: `to`, or a message link in `thread`.' };

  // A thread link decides the conversation; `to` may only repeat it
  let channel = threadRef?.channel;
  if (to) {
    const target = await resolveRecipient(directory, to);
    if ('error' in target) return target;
    if (channel && channel !== target.channel) {
      return { error: `The thread link is in ${channel}, not ${to}. Leave \`to\` out to reply there.` };
    }
    channel = target.channel;
  }
  const where = `${to || channel}${threadRef ? ' (in thread)' : ''}`;
  return { channel: /** @type {string} */ (channel), threadTs: threadRef?.ts, where };
}

/**
 * Resolve `to`: 'me', a Slack ID, '@person' or '#channel' (a user ID posts to the DM with Fenix).
 * @param {SlackDirectory} directory
 * @param {string} to
 * @returns {Promise<{ channel: string } | { error: string }>}
 */
async function resolveRecipient(directory, to) {
  const value = to.trim();
  if (value.toLowerCase() === 'me') {
    return config.ownerIds[0] ? { channel: config.ownerIds[0] } : { error: 'No bot owner is configured for "me".' };
  }
  if (SLACK_ID.test(value)) return { channel: value };
  if (value.startsWith('@')) {
    const matches = await directory.findMembers(value.slice(1));
    if (matches.length === 1) return { channel: matches[0].id };
    if (matches.length > 1) {
      return {
        error: `"${value}" matches ${matches.map((m) => `${personName(m)} (${m.id})`).join(', ')}. Use the user ID.`,
      };
    }
    return { error: `No workspace member is called "${value.slice(1)}". Use their Slack handle or user ID.` };
  }
  const found = await directory.channelByName(value);
  if (found) return { channel: found.id };
  const close = await directory.similarChannels(value);
  const bot = await directory.bot();
  return {
    error:
      `No channel called "${value}".${close.length ? ` Did you mean ${close.join(', ')}?` : ''} ${CHANNEL_RULES} ` +
      `So unless the name is mistyped, "${value}" is a private channel: invite Fenix with ${inviteHint(bot)}.`,
  };
}

/**
 * The link to a message.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channel
 * @param {string} ts
 * @returns {Promise<string | null>}
 */
const permalink = (client, channel, ts) =>
  client.chat
    .getPermalink({ channel, message_ts: ts })
    .then((r) => r.permalink || null)
    .catch(() => null);

/**
 * Replace the text of a message Fenix posted; returns the message link. Slack formats an edit differently from a new
 * message unless told not to (`parse`).
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ channel: string, editTs: string }} target
 * @param {string} text
 * @returns {Promise<string | null>}
 */
async function editText(client, { channel, editTs }, text) {
  await client.chat.update({ channel, ts: editTs, text, parse: 'none' });
  return permalink(client, channel, editTs);
}

/** Slack errors that mean Fenix may not read there, though it may have posted. */
const UNREADABLE = new Set(['not_in_channel', 'channel_not_found', 'missing_scope']);

/**
 * Resolve slack_edit_message's link to the message, or explain why it cannot be edited. Slack itself refuses anyone
 * else's message; a message with buttons or a card is refused here, because an edit would remove them. Where Fenix
 * may not read (a channel it posts in without being a member), only Slack's own check applies.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackDirectory} directory
 * @param {string} link
 * @returns {Promise<SendTarget | { error: string }>}
 */
async function resolveEditTarget(client, directory, link) {
  const ref = parseMessageLink(link);
  if (!ref) return { error: `"${link}" is not a Slack message link (Copy link on the message gives one).` };
  // Rebuilt from its parts, so what an owner approves is this link and nothing the caller wrote around it
  const thread = ref.threadTs ? `?thread_ts=${ref.threadTs}&cid=${ref.channel}` : '';
  const { hostname } = new URL(link.trim());
  const where = `https://${hostname}/archives/${ref.channel}/p${ref.ts.replace('.', '')}${thread}`;
  const target = { channel: ref.channel, editTs: ref.ts, where };
  /** @type {any} */
  let m;
  try {
    m = await findMessage(client, ref);
  } catch (e) {
    if (!UNREADABLE.has(errorText(e))) return { error: `Could not look at the message: ${errorText(e)}` };
    return target;
  }
  if (!m) return { error: 'That message does not exist any more.' };
  const bot = await directory.bot();
  if (bot && m.user !== bot.userId) return { error: 'Fenix did not post that message, and can only edit its own.' };
  if ((m.blocks || []).some((/** @type {any} */ b) => b.type !== 'rich_text')) {
    return {
      error: 'That message has a card or buttons, which an edit would remove. Only plain messages can be edited.',
    };
  }
  return { ...target, before: m.text || '' };
}

/**
 * Post text; returns the message link.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SendTarget} target
 * @param {string} text
 * @returns {Promise<string | null>}
 */
async function postText(client, target, text) {
  const posted = await client.chat.postMessage({
    channel: target.channel,
    text,
    thread_ts: target.threadTs,
    unfurl_links: false,
  });
  return permalink(client, /** @type {string} */ (posted.channel), /** @type {string} */ (posted.ts));
}

/**
 * Post a file (image, video, PDF or text) with `text` as its caption, in one message; returns the message link.
 * File uploads need a conversation ID, so a user ID is first turned into Fenix's DM with them.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SendTarget} target
 * @param {string} text
 * @param {SendAttachment} attachment
 * @returns {Promise<string | null>}
 */
async function postAttachment(client, target, text, attachment) {
  const channel = await conversationFor(client, target.channel);
  const ts = await uploadFileToSlack(client, { channel, threadTs: target.threadTs, comment: text, file: attachment });
  return permalink(client, channel, ts);
}

/**
 * A conversation ID for a channel or user: users get Fenix's DM with them.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} channelOrUser
 * @returns {Promise<string>}
 */
export async function conversationFor(client, channelOrUser) {
  if (!USER_ID_RE.test(channelOrUser)) return channelOrUser;
  const dm = await client.conversations.open({ users: channelOrUser });
  return /** @type {string} */ (dm.channel?.id);
}

/**
 * Post a message to a resolved target as Fenix, or edit the one it names, and describe the outcome (link, and the
 * recipient's status for a DM). Used by the tool and by the Slack approval button.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackDirectory} directory
 * @param {SendTarget} target
 * @param {string} text - may be empty when an attachment is given
 * @param {SendAttachment} [attachment] - posted with `text` as its caption, in one message (the caller releases it)
 * @returns {Promise<ReturnType<typeof textResult>>}
 */
export async function deliverMessage(client, directory, target, text, attachment) {
  try {
    if (target.editTs) {
      const link = await editText(client, { channel: target.channel, editTs: target.editTs }, text);
      return textResult(`Edited. ${link ?? target.where}`);
    }
    const link = attachment
      ? await postAttachment(client, target, text, attachment)
      : await postText(client, target, text);
    const bot = await directory.bot();
    const as = bot ? ` as "${bot.name}" (@${bot.handle})` : '';
    const sent = `Sent${as} to ${target.where}.${link ? ` ${link}` : ''}`;
    // For a DM, say if the person has a status (vacation, sick, focus...) so the user knows
    const person = USER_ID_RE.test(target.channel)
      ? (await directory.members().catch(() => [])).find((m) => m.id === target.channel)
      : null;
    const status = person ? describeStatus(person) : '';
    return textResult(status ? `${sent}\nNote: ${personName(person)} has ${status}.` : sent);
  } catch (e) {
    const code = /** @type {any} */ (e).data?.error;
    const bot = await directory.bot();
    return textResult(
      code ? explainSlackError(code, target.where, bot) : `Could not send the message: ${errorText(e)}`,
      true,
    );
  }
}

/**
 * @typedef {Object} SendToolOptions
 * @property {(target: SendTarget, text: string, attachment?: SendAttachment) => Promise<ReturnType<typeof textResult>>} [approve]
 *   instead of posting, hand the resolved draft to the owner for approval (it then owns the attachment)
 * @property {(id: string) => Omit<SendAttachment, 'alt'> | null} [takeAttachment]
 *   turn an upload_id into its file (once); without it the tool takes no attachments
 * @property {string} [uploadHint] - how this connection uploads a file, shown in the tool description
 */

/**
 * Tool that posts a message as Fenix to a channel, a DM or a thread, optionally with an uploaded file.
 * It changes something, so it is never in READ_ONLY_TOOLS: the MCP server offers it only to
 * connections allowed to send.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackDirectory} [directory] - shared with the other Slack tools; a private one by default
 * @param {SendToolOptions} [options]
 */
export function createSlackSendMessageTool(
  client,
  directory = slackDirectory(client),
  { approve, takeAttachment, uploadHint } = {},
) {
  return tool(
    'slack_send_message',
    'Post a message as Fenix (the team bot) in Slack: to a channel, as a DM, or as a reply in a thread. ' +
      'Write the finished message in Slack mrkdwn; it is sent exactly as given. Returns the message link. ' +
      'Before DMing someone, check slack_users for the right person and tell the user if they are away or on ' +
      'vacation. If a channel is not found, check slack_channels for the exact name before suggesting an invite.' +
      (takeAttachment
        ? ' To attach an image, video, PDF or text/log file, upload the file first and pass the returned upload_id as `attachment`' +
          (uploadHint ? `: ${uploadHint}` : '.') +
          ' The text becomes its caption in the same message.'
        : '') +
      (approve
        ? ' On this connection every message first goes to the owner in Slack, who must click Send before it is posted.'
        : ''),
    {
      to: z
        .string()
        .max(MAX_QUERY_CHARS)
        .optional()
        .describe(
          "Where to post: 'me' (DM the bot owner), '#channel-name', '@person' (DM by handle or name), " +
            'or a Slack channel or user ID. May be left out when `thread` is a message link.',
        ),
      text: z
        .string()
        .max(MAX_MESSAGE_CHARS)
        .optional()
        .describe(
          'The message in Slack mrkdwn: *bold*, _italic_, `code`, ```blocks```, <https://url|label>, <@U123> mentions. ' +
            'Required unless an attachment is given.',
        ),
      thread: z
        .string()
        .optional()
        .describe(
          'Reply in a thread: the link to a message in it (https://<workspace>.slack.com/archives/…) or its ts.',
        ),
      ...(takeAttachment
        ? {
            attachment: z.string().optional().describe('upload_id of a file uploaded to Fenix (see the description).'),
            attachment_alt: z
              .string()
              .max(1000)
              .optional()
              .describe('Short description of an image for screen readers (ignored for other files).'),
            image: z.string().optional().describe('Same as `attachment` (older name).'),
            image_alt: z.string().max(1000).optional().describe('Same as `attachment_alt` (older name).'),
          }
        : {}),
    },
    async (/** @type {any} */ { to, text = '', thread, attachment, attachment_alt, image, image_alt }) => {
      const uploadId = attachment || image;
      if (!text.trim() && !uploadId) return textResult('Give the message `text`, an `attachment`, or both.', true);
      /** @type {Awaited<ReturnType<typeof resolveSendTarget>>} */
      let target;
      try {
        target = await resolveSendTarget(directory, { to, thread });
      } catch (e) {
        return toolError('Could not look up where to send it', e);
      }
      if ('error' in target) return textResult(target.error, true);
      if (!uploadId) return approve ? approve(target, text) : deliverMessage(client, directory, target, text);

      const upload = takeAttachment?.(uploadId);
      if (!upload) {
        return textResult(
          `No upload "${uploadId}" for this connection: it expired (uploads last 1 hour), was already used, ` +
            'or was uploaded with another token. Upload it again.',
          true,
        );
      }
      /** @type {SendAttachment} */
      const file = { ...upload, alt: attachment_alt || image_alt };
      if (approve) return approve(target, text, file); // the draft owns the file now
      try {
        return await deliverMessage(client, directory, target, text, file);
      } finally {
        file.release();
      }
    },
  );
}

/**
 * Tool that replaces the text of a message Fenix posted. Like slack_send_message it changes something, so it is
 * offered to the same connections only, with the same approval.
 * @param {import('@slack/web-api').WebClient} client
 * @param {SlackDirectory} [directory]
 * @param {Pick<SendToolOptions, 'approve'>} [options]
 */
export function createSlackEditMessageTool(client, directory = slackDirectory(client), { approve } = {}) {
  return tool(
    'slack_edit_message',
    "Replace the text of a message Fenix posted in Slack (never anyone else's, and not one with a card or buttons). " +
      'Give the link to the message and the whole new text in Slack mrkdwn. Slack shows no "edited" label on a bot\'s ' +
      'message and notifies nobody newly mentioned, so for a real correction people should notice, reply instead.' +
      (approve
        ? ' On this connection every edit first goes to the owner in Slack, who must click Send before it is made.'
        : ''),
    {
      message: z
        .string()
        .max(500)
        .describe('Link to the message (https://<workspace>.slack.com/archives/…), as slack_send_message returned it.'),
      text: z.string().min(1).max(MAX_MESSAGE_CHARS).describe('The whole new message in Slack mrkdwn.'),
    },
    async ({ message, text }) => {
      if (!text.trim()) return textResult('Give the new `text`.', true);
      /** @type {Awaited<ReturnType<typeof resolveEditTarget>>} */
      let target;
      try {
        target = await resolveEditTarget(client, directory, message);
      } catch (e) {
        return toolError('Could not read the message', e);
      }
      if ('error' in target) return textResult(target.error, true);
      if (target.before === text) return textResult('The message already says exactly that.', true);
      return approve ? approve(target, text) : deliverMessage(client, directory, target, text);
    },
  );
}
