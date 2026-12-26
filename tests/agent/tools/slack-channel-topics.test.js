import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

import { createChannelTopicTools } from '../../../agent/tools/slack-channel-topics.js';
import { slackSurface } from '../../../chat/slack.js';
import { takeAction } from '../../../utils/pending-actions.js';

/** @type {any} */
let client;
/** Slack's error for a topic, by channel. @type {Record<string, string>} */
let refused;
/** @type {any[]} what Slack was told to set, in order */
let sets;
/** Its own person per test, so changes left waiting never add up. */
let userId = 'U0ASKER0';
let tests = 0;

beforeEach(() => {
  userId = `U0ASKER${++tests}`;
  refused = {};
  sets = [];
  const set = mock.fn(async (/** @type {any} */ args) => {
    if (args.topic !== undefined && refused[args.channel]) {
      throw Object.assign(new Error('An API error occurred'), { data: { error: refused[args.channel] } });
    }
    sets.push(args);
    return { ok: true };
  });
  client = {
    auth: { test: mock.fn(async () => ({ user_id: 'U0BOT' })) },
    users: { info: mock.fn(async () => ({ user: { name: 'fenix_bot', real_name: 'Fenix (dev)' } })) },
    chat: { postMessage: mock.fn(async () => ({ ok: true })) },
    conversations: {
      list: mock.fn(async (/** @type {any} */ { types }) => ({
        channels: [
          {
            id: 'C0RANDOM',
            name: 'random',
            is_member: true,
            topic: { value: '' },
            purpose: { value: 'Q&amp;A, jokes go to <#C0MEMES|memes>, news to <#C0NEWS|>' },
          },
          { id: 'C0NEWS', name: 'team-news', is_member: true, topic: { value: 'News' }, purpose: { value: '' } },
          { id: 'C0FAR', name: 'far-away', is_member: false, topic: { value: '' }, purpose: { value: '' } },
          ...(types.includes('private') ? [{ id: 'C0SECRET', name: 'secret', is_private: true, is_member: true }] : []),
        ],
      })),
      setTopic: set,
      setPurpose: set,
    },
  };
});

/** @param {string} name @param {object} args */
const call = async (name, args) => {
  const deps = /** @type {any} */ ({
    surface: slackSurface({ client, channelId: 'D1', threadTs: '1.0', messageTs: '1.0' }),
    client,
    channelId: 'D1',
    threadTs: '1.0',
    userId,
  });
  const found = createChannelTopicTools(deps, () => true).find((t) => t.name === name);
  const r = await /** @type {any} */ (found).handler(args, {});
  return { text: r.content[0].text, isError: Boolean(r.isError) };
};
/** @param {object[]} channels */
const change = (channels) => call('slack_channel_topics_change', { channels });
const posted = () => client.chat.postMessage.mock.calls.at(-1).arguments[0].blocks;
const shown = () => posted()[0].text.text;
const click = async () => {
  const { value } = posted().find((/** @type {any} */ b) => b.type === 'actions').elements[0];
  const r = await /** @type {any} */ (takeAction(value, userId)).run();
  return { text: r.content[0].text, isError: Boolean(r.isError) };
};

describe('slack_channel_topics', () => {
  it('lists public channels with their texts as people read them', async () => {
    const { text } = await call('slack_channel_topics', {});
    assert.match(
      text,
      /#random \(C0RANDOM\)\n {2}topic: none\n {2}description: Q&A, jokes go to #memes, news to #team-news/,
    );
    assert.match(text, /#far-away \(C0FAR\) \(Fenix is not a member\)/);
    assert.ok(!text.includes('secret'));
    assert.ok(!(await call('slack_channel_topics', { query: '#news' })).text.includes('random'));
  });
});

describe('slack_channel_topics_change', () => {
  it('changes several channels with one click, after showing each new text and what it replaces', async () => {
    const r = await change([
      { channel: '#random', topic: ':game_die: R&D <!here>', description: 'Anything' },
      { channel: 'Team-News', topic: 'Releases', description: '' },
    ]);
    assert.match(r.text, /^Not done yet/);
    assert.deepStrictEqual(sets, []);
    assert.match(shown(), /\*#random\*\n> Topic: :game_die: R&amp;D &lt;!here&gt;\n> Description: Anything\n/);
    assert.match(
      shown(),
      /> _replaces:_ Q&amp;A, jokes go to #memes, news to #team-news\n\*#team-news\*\n> Topic: Releases\n> _replaces:_ News/,
    );
    assert.ok(!shown().includes('_cleared_'), 'a text that is empty already is no change');
    assert.deepStrictEqual(await click(), {
      text: 'Changed: #random topic, #random description, #team-news topic.',
      isError: false,
    });
    assert.deepStrictEqual(sets, [
      { channel: 'C0RANDOM', topic: ':game_die: R&D <!here>' },
      { channel: 'C0RANDOM', purpose: 'Anything' },
      { channel: 'C0NEWS', topic: 'Releases' },
    ]);
  });

  it('knows a channel by its mention, as Slack writes one picked from its list, and by its ID', async () => {
    await change([
      { channel: '<#C0RANDOM>', topic: 'A' },
      { channel: '<#C0NEWS|>', topic: 'B' },
    ]);
    await click();
    await change([{ channel: 'C0NEWS', description: 'C' }]);
    await click();
    assert.deepStrictEqual(sets, [
      { channel: 'C0RANDOM', topic: 'A' },
      { channel: 'C0NEWS', topic: 'B' },
      { channel: 'C0NEWS', purpose: 'C' },
    ]);
    const { text } = await call('slack_channel_topics', { query: '<#C0NEWS|team-news>' });
    assert.match(text, /^#team-news \(C0NEWS\)\n[^#]*$/);
    assert.ok((await change([{ channel: '<#C0GONE>', topic: 'A' }])).isError);
  });

  it('says what was changed and what Slack refused', async () => {
    refused = { C0RANDOM: 'missing_scope' };
    await change([
      { channel: 'random', topic: 'A' },
      { channel: 'team-news', topic: '' },
    ]);
    assert.match(shown(), /> Topic: _cleared_\n> _replaces:_ News/);
    assert.deepStrictEqual(await click(), {
      text: 'Changed: #team-news topic. Failed: #random topic (missing_scope).',
      isError: true,
    });
  });

  it('asks nobody to confirm a change that cannot be made', async () => {
    for (const [channels, why] of /** @type {Array<[object[], RegExp]>} */ ([
      [
        [
          { channel: 'random', topic: 'A' },
          { channel: 'team-new', topic: 'A' },
        ],
        /Did you mean #team-news\?/,
      ],
      [[{ channel: 'secret', topic: 'A' }], /No public channel is called "secret"/],
      [[{ channel: 'far-away', topic: 'A' }], /not in #far-away\. Invite it there with \/invite @fenix_bot/],
      [
        [
          { channel: 'random', topic: 'A' },
          { channel: '#random', topic: 'B' },
        ],
        /twice/,
      ],
      [[{ channel: 'team-news', topic: 'News' }], /already have these texts/],
    ])) {
      const r = await change(channels);
      assert.match(r.text, why);
      assert.ok(r.isError);
    }
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });
});
