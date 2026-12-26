import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { errorText, textResult, toolError } from '../../utils/helpers.js';
import { channelIdIn, escapeSlack, replaceChannelMentions, slackList, typedText } from '../../utils/slack.js';
import { MAX_QUERY_CHARS, slackDirectory } from '../../utils/slack-directory.js';
import { confirmed } from './confirmed.js';
import { inviteHint } from './slack.js';

// The topic (at the top of a channel) and the description (Slack's "purpose", in its details) of public channels, for
// the agent: read them, and change them after a Confirm click. Slack lets a bot change them only where it is a member.

/** Longest topic or description Slack accepts. */
const MAX_CHARS = 250;
/** Most channels in one change, so what one click makes stays readable. */
const MAX_CHANNELS = 10;

/**
 * A public channel as it is now, its texts as people read them.
 * @typedef {{ id: string, name: string, isMember: boolean, topic: string, description: string }} ChannelTexts
 */

/**
 * Every public channel with its texts, always read fresh: a change is shown next to what it replaces.
 * @param {import('@slack/web-api').WebClient} client
 * @returns {Promise<ChannelTexts[]>}
 */
async function publicChannels(client) {
  /** @type {any[]} */
  const found = [];
  const args = { types: 'public_channel', exclude_archived: true, limit: 1000 };
  for await (const c of slackList((a) => client.conversations.list(a), args, 'channels')) {
    found.push(c);
  }
  const names = new Map(found.map((c) => [c.id, c.name]));
  const plain = (/** @type {string} */ text = '') =>
    typedText(replaceChannelMentions(text, (id, name) => `#${names.get(id) || name || id}`)).trim();
  return found
    .map((c) => ({
      id: c.id,
      name: c.name,
      isMember: Boolean(c.is_member),
      topic: plain(c.topic?.value),
      description: plain(c.purpose?.value),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** @param {string} name */
const bareName = (name) => name.trim().replace(/^#/, '').toLowerCase();

/**
 * Whether a channel is the one named: by its name, its ID or its mention (`<#C123>`), which is how a channel picked
 * from Slack's list reaches the agent.
 * @param {ChannelTexts} channel
 * @param {string} named
 */
const isNamed = (channel, named) =>
  channel.id === (channelIdIn(named) ?? named.trim()) || channel.name.toLowerCase() === bareName(named);

/**
 * The two texts of a channel: what people call them, and Slack's call that sets each.
 * @type {Array<{ field: 'topic' | 'description', label: string, set: (client: import('@slack/web-api').WebClient, channel: string, text: string) => Promise<unknown> }>}
 */
const FIELDS = [
  {
    field: 'topic',
    label: 'Topic',
    set: (client, channel, topic) => client.conversations.setTopic({ channel, topic }),
  },
  {
    field: 'description',
    label: 'Description',
    set: (client, channel, purpose) => client.conversations.setPurpose({ channel, purpose }),
  },
];

/** @typedef {{ channel: string, topic?: string, description?: string }} WantedTexts */

/**
 * One channel's change: only the texts that differ from the ones it has.
 * @typedef {{ id: string, name: string, topic?: string, description?: string }} ChannelChange
 */

/**
 * The channel tools of one agent run, for the person it works for.
 * @param {import('./confirmed.js').ConfirmDeps} deps
 * @param {(userId: string) => boolean} may
 * @returns {import('./confirmed.js').AgentTool[]}
 */
export function createChannelTopicTools(deps, may) {
  const { client } = deps;
  const directory = slackDirectory(client);

  const read = tool(
    'slack_channel_topics',
    'The topic and description of the public Slack channels, with their IDs (a mention such as <#C123> holds the ID), ' +
      'and whether Fenix is a member of each.',
    {
      query: z
        .string()
        .max(MAX_QUERY_CHARS)
        .optional()
        .describe('Only channels whose name contains this text, or the one with this ID or mention. Leave out for all'),
    },
    async ({ query }) => {
      try {
        const wanted = query ?? '';
        const found = (await publicChannels(client)).filter(
          (c) => c.name.toLowerCase().includes(bareName(wanted)) || isNamed(c, wanted),
        );
        if (!found.length) return textResult(`No public channel matches "${query}".`);
        return textResult(
          found
            .map(
              (c) =>
                `#${c.name} (${c.id})${c.isMember ? '' : ' (Fenix is not a member)'}\n` +
                `  topic: ${c.topic || 'none'}\n  description: ${c.description || 'none'}`,
            )
            .join('\n'),
        );
      } catch (e) {
        return toolError('Could not read the channels', e);
      }
    },
  );

  const change = tool(
    'slack_channel_topics_change',
    'Change the topic, the description or both of public Slack channels, all of them in one call.',
    {
      channels: z
        .array(
          z.object({
            channel: z
              .string()
              .max(MAX_QUERY_CHARS)
              .describe('its name such as #team-news, its ID, or its mention <#C123> as the person wrote it'),
            topic: z
              .string()
              .max(MAX_CHARS)
              .optional()
              .describe('the new topic, "" to clear it; leave out to keep the one it has'),
            description: z
              .string()
              .max(MAX_CHARS)
              .optional()
              .describe('the new description, "" to clear it; leave out to keep the one it has'),
          }),
        )
        .min(1)
        .max(MAX_CHANNELS),
    },
    // With the arguments describe() resolved: exactly what the person was shown
    async (/** @type {any} */ { changes }) => {
      /** @type {string[]} */
      const done = [];
      /** @type {string[]} */
      const failed = [];
      for (const c of /** @type {ChannelChange[]} */ (changes)) {
        for (const { field, set } of FIELDS) {
          const text = c[field];
          if (text === undefined) continue;
          try {
            await set(client, c.id, text);
            done.push(`#${c.name} ${field}`);
          } catch (e) {
            failed.push(`#${c.name} ${field} (${errorText(e)})`);
          }
        }
      }
      const parts = [done.length && `Changed: ${done.join(', ')}.`, failed.length && `Failed: ${failed.join(', ')}.`];
      return textResult(parts.filter(Boolean).join(' '), failed.length > 0);
    },
  );

  return [
    read,
    confirmed(
      change,
      async (/** @type {{ channels: WantedTexts[] }} */ { channels }) => {
        const all = await publicChannels(client);
        /** @type {ChannelChange[]} */
        const changes = [];
        /** @type {string[]} */
        const shown = [];
        for (const wanted of channels) {
          const now = all.find((c) => isNamed(c, wanted.channel));
          if (!now) {
            const close = await directory.similarChannels(bareName(wanted.channel));
            const hint = close.length ? ` Did you mean ${close.join(', ')}?` : '';
            return { error: `No public channel is called "${wanted.channel}"; private ones cannot be changed.${hint}` };
          }
          if (changes.some((c) => c.id === now.id)) return { error: `#${now.name} is in the list twice.` };
          if (!now.isMember) {
            return {
              error: `Fenix is not in #${now.name}. Invite it there with ${inviteHint(await directory.bot())}.`,
            };
          }
          /** @type {ChannelChange} */
          const one = { id: now.id, name: now.name };
          const lines = [];
          for (const { field, label } of FIELDS) {
            const text = wanted[field]?.trim();
            if (text === undefined || text === now[field]) continue;
            one[field] = text;
            lines.push(`${label}: ${text ? escapeSlack(text) : '_cleared_'}`);
            if (now[field]) lines.push(`_replaces:_ ${escapeSlack(now[field])}`);
          }
          if (!lines.length) continue;
          changes.push(one);
          shown.push(`*#${now.name}*\n${lines.map((l) => `> ${l.replace(/\n/g, '\n> ')}`).join('\n')}`);
        }
        if (!changes.length) return { error: 'Those channels already have these texts.' };
        return { what: `*Change the texts of these channels*\n${shown.join('\n')}`, args: { changes } };
      },
      deps,
      may,
    ),
  ];
}
