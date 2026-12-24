import { cachedFor } from './cache.js';
import { settle } from './helpers.js';
import { slackList } from './slack.js';

// The one way Fenix looks up who and what is in the Slack workspace: its channels, its people and Fenix's own user,
// one directory per client, read again every few minutes.

/** Longest name or search text accepted: Slack's longest channel name is 80 characters. */
export const MAX_QUERY_CHARS = 200;
/** How long the channel and member directories are reused before asking Slack again. */
const DIRECTORY_TTL_MS = 10 * 60_000;

/**
 * Fenix's own Slack identity, so messages name the right bot (its display name may differ from "Fenix").
 * @typedef {{ userId: string, handle: string, name: string }} BotIdentity
 */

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
