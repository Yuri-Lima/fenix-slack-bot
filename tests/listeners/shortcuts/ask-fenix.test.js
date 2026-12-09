import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.SLACK_USER_TOKEN = 'xoxp-owner';

/** @type {any[]} */
const replies = [];
mock.module('../../../listeners/reply-with-agent.js', {
  namedExports: { replyWithAgent: async (/** @type {any} */ opts) => replies.push(opts) },
});

const { handleAskFenixShortcut } = await import('../../../listeners/shortcuts/ask-fenix.js');
const { handleAskFenixModal } = await import('../../../listeners/views/ask-fenix-modal.js');
const { ASK_BLOCK, ASK_INPUT, ASK_MODAL_CALLBACK } = await import('../../../listeners/views/ask-fenix-builder.js');
const { ACCESS_DENIED_MESSAGE } = await import('../../../utils/input-guard.js');

const logger = { error: mock.fn(), warn: mock.fn(), info: mock.fn() };
/** Slack's error for a conversation the bot is not in. */
const notFound = () => Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } });

/** A DM between two people: only the user token (U0OWNER's) can read it. */
function fakeClient() {
  const thread = [
    {
      user: 'U0DENNES',
      ts: '10.0',
      text: 'connection pool exhausted',
      files: [{ name: 'a.png', url_private: 'https://files.slack.com/a.png' }],
    },
    { user: 'U0OWNER', ts: '10.5', text: 'make a ticket', files: [] },
  ];
  /** @param {any} args */
  const asUser = (args, value) => (args.token === 'xoxp-owner' ? value : Promise.reject(notFound()));
  return {
    auth: { test: mock.fn(async () => ({ user_id: 'U0OWNER' })) },
    users: { info: mock.fn(async ({ user }) => ({ user: { real_name: `Name-${user}` } })) },
    conversations: {
      replies: mock.fn(async (args) => asUser(args, { messages: thread })),
      open: mock.fn(async () => ({ channel: { id: 'D0FENIX' } })),
    },
    chat: {
      getPermalink: mock.fn(async (args) => asUser(args, { permalink: 'https://x.slack.com/archives/D0PAIR/p105' })),
      postMessage: mock.fn(async () => ({ ok: true, ts: '20.0' })),
    },
    views: { open: mock.fn(async () => ({ ok: true })) },
  };
}

const shortcut = (/** @type {string} */ user) => ({
  trigger_id: 'T1',
  user: { id: user },
  channel: { id: 'D0PAIR' },
  message: { ts: '10.5', thread_ts: '10.0', user: 'U0OWNER', text: 'make a ticket' },
});

/** The modal's submission by `user` with `question`. */
const submission = (/** @type {string} */ user, /** @type {string} */ question) => ({
  user: { id: user },
  view: {
    private_metadata: JSON.stringify({ channelId: 'D0PAIR', messageTs: '10.5', threadTs: '10.0' }),
    state: { values: { [ASK_BLOCK]: { [ASK_INPUT]: { value: question } } } },
  },
});

/** Submit the modal; returns what it was acknowledged with. */
async function submit(/** @type {any} */ client, /** @type {string} */ user, /** @type {string} */ question) {
  const ack = mock.fn(async () => {});
  await handleAskFenixModal(
    /** @type {any} */ ({ ack, body: submission(user, question), client, context: { botUserId: 'U0BOT' }, logger }),
  );
  return ack.mock.calls[0]?.arguments[0];
}

beforeEach(() => {
  replies.length = 0;
});

describe('handleAskFenixShortcut', () => {
  it('opens the question form, which keeps only where the message is', async () => {
    const client = fakeClient();
    await handleAskFenixShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0ALLOWED'), client, logger }),
    );
    const { view } = client.views.open.mock.calls[0].arguments[0];
    assert.strictEqual(view.callback_id, ASK_MODAL_CALLBACK);
    assert.deepStrictEqual(JSON.parse(view.private_metadata), {
      channelId: 'D0PAIR',
      messageTs: '10.5',
      threadTs: '10.0',
    });
    assert.strictEqual(client.conversations.replies.mock.callCount(), 0, 'nothing is read before the question');
  });

  it('shows the access-denied notice to anyone else', async () => {
    const client = fakeClient();
    await handleAskFenixShortcut(
      /** @type {any} */ ({ ack: async () => {}, shortcut: shortcut('U0STRANGER'), client, logger }),
    );
    const { view } = client.views.open.mock.calls[0].arguments[0];
    assert.strictEqual(view.callback_id, undefined);
    assert.strictEqual(view.blocks[0].text.text, ACCESS_DENIED_MESSAGE);
  });
});

describe('handleAskFenixModal', () => {
  it('reads a DM between two people with its owner’s user token and answers in their DM with Fenix', async () => {
    const client = fakeClient();
    assert.strictEqual(await submit(client, 'U0OWNER', 'Create a ticket and assign it to Dennes'), undefined);

    const [root] = client.chat.postMessage.mock.calls.map((c) => c.arguments[0]);
    assert.strictEqual(root.channel, 'D0FENIX');
    assert.match(root.text, /Ask Fenix\* about <https:\/\/x\.slack\.com\/archives\/D0PAIR\/p105\|this message>/);
    assert.match(root.text, /\n>Create a ticket and assign it to Dennes$/);

    assert.strictEqual(replies.length, 1);
    const r = replies[0];
    assert.deepStrictEqual([r.channelId, r.threadTs, r.messageTs, r.userId], ['D0FENIX', '20.0', '20.0', 'U0OWNER']);
    assert.strictEqual(r.text, 'Create a ticket and assign it to Dennes');
    assert.strictEqual(r.existingSessionId, null);
    assert.match(r.source.text, /The thread the question is about \(asked about the message by Name-U0OWNER/);
    assert.match(r.source.text, /connection pool exhausted/);
    assert.strictEqual(r.source.token, 'xoxp-owner', 'its files are downloaded with the token that read them');
    assert.deepStrictEqual(
      r.source.files.map((/** @type {any} */ f) => f.name),
      ['a.png'],
    );
  });

  it('never reads with the user token for someone else', async () => {
    const client = fakeClient();
    await submit(client, 'U0ALLOWED', 'Summarise this');
    assert.strictEqual(replies.length, 0);
    assert.ok(client.conversations.replies.mock.calls.every((c) => !c.arguments[0].token));
    const [warning] = client.chat.postMessage.mock.calls.map((c) => c.arguments[0]);
    assert.strictEqual(warning.channel, 'D0FENIX');
    assert.match(warning.text, /could not read that message \(channel_not_found\)/);
  });

  it('refuses a question with a password in it, in the form, before reading anything', async () => {
    const client = fakeClient();
    const ack = await submit(client, 'U0OWNER', 'log in with password=Geheim1 and check');
    assert.strictEqual(ack.response_action, 'errors');
    assert.ok(ack.errors[ASK_BLOCK]);
    assert.strictEqual(client.conversations.replies.mock.callCount(), 0);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });

  it('does nothing for people who may not use Fenix', async () => {
    const client = fakeClient();
    await submit(client, 'U0STRANGER', 'Summarise this');
    assert.strictEqual(client.conversations.open.mock.callCount(), 0);
    assert.strictEqual(replies.length, 0);
  });
});
