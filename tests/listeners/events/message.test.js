import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';
import { handleMessage } from '../../../listeners/events/message.js';
import { sessionStore } from '../../../thread-context/index.js';
import { isUserMessage } from '../../../utils/slack.js';

const OUTSIDER = 'U0OUTSIDER';
const OWNER = 'U0OWNER';

describe('handleMessage access gate', () => {
  let fakeClient;
  let fakeContext;
  let fakeLogger;
  let say;

  const run = (event) => handleMessage({ client: fakeClient, context: fakeContext, event, logger: fakeLogger, say });

  beforeEach(() => {
    fakeClient = {
      users: { info: mock.fn(async () => ({ user: { real_name: 'Outsider' } })) },
      chat: { postMessage: mock.fn(async () => ({ ok: true })) },
    };
    fakeContext = { botUserId: 'U0BOT' };
    fakeLogger = { error: mock.fn(), warn: mock.fn() };
    say = mock.fn(async () => ({ ok: true }));
  });

  it('stays silent on a top-level channel message that does not mention the bot', async () => {
    await run({ channel: 'C1', channel_type: 'channel', user: OUTSIDER, text: 'hello team', ts: '1.0' });
    assert.strictEqual(say.mock.callCount(), 0);
  });

  it('stays silent on a channel thread reply that does not mention the bot', async () => {
    await run({ channel: 'C1', channel_type: 'channel', user: OUTSIDER, text: 'reply', ts: '2.0', thread_ts: '1.0' });
    assert.strictEqual(say.mock.callCount(), 0);
  });

  it('stays silent in a thread the bot is engaged in when the reply does not mention it', async () => {
    sessionStore.setSession('C2', '1.0', OWNER, 'session-1');
    await run({ channel: 'C2', channel_type: 'channel', user: OUTSIDER, text: 'reply', ts: '2.0', thread_ts: '1.0' });
    assert.strictEqual(say.mock.callCount(), 0);
  });

  it('stays silent for a whitelisted user in a thread the bot is engaged in without a mention', async () => {
    sessionStore.setSession('C3', '1.0', OWNER, 'session-2');
    await run({
      channel: 'C3',
      channel_type: 'channel',
      user: OWNER,
      text: 'thanks Daniel',
      ts: '2.0',
      thread_ts: '1.0',
    });
    assert.strictEqual(say.mock.callCount(), 0);
  });

  it('replies with the gate message to a DM from a non-whitelisted user', async () => {
    await run({ channel: 'D1', channel_type: 'im', user: OUTSIDER, text: 'hi', ts: '3.0' });
    assert.strictEqual(say.mock.callCount(), 1);
    assert.match(say.mock.calls[0].arguments[0].text, /work in progress/);
  });
});

describe('isUserMessage', () => {
  it('accepts plain messages and messages with files, not edits or deletions', () => {
    assert.ok(isUserMessage(/** @type {any} */ ({ text: 'hi' })));
    assert.ok(isUserMessage(/** @type {any} */ ({ subtype: 'file_share', text: 'see screenshot', files: [{}] })));
    assert.ok(!isUserMessage(/** @type {any} */ ({ subtype: 'message_changed' })));
    assert.ok(!isUserMessage(/** @type {any} */ ({ subtype: 'message_deleted' })));
  });
});

describe('handleMessage with files and the named list', () => {
  it('answers a DM with files from an outsider with the access reply instead of dropping it', async () => {
    const say = mock.fn(async () => ({ ok: true }));
    const client = {
      users: { info: mock.fn(async () => ({ user: { real_name: 'Outsider' } })) },
      chat: { postMessage: mock.fn(async () => ({ ok: true })) },
    };
    const event = {
      channel: 'D9',
      channel_type: 'im',
      subtype: 'file_share',
      user: OUTSIDER,
      text: 'look',
      ts: '9.0',
      files: [{}],
    };
    await handleMessage(
      /** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger: { error() {}, warn() {} }, say }),
    );
    assert.strictEqual(say.mock.callCount(), 1);
    assert.match(say.mock.calls[0].arguments[0].text, /work in progress/);
  });
});

describe('handleMessage owner commands', () => {
  it('answers with the error reply when a command fails, instead of failing silently', async () => {
    const say = mock.fn(async () => ({ ok: true }));
    const client = {
      users: { info: mock.fn(async () => ({ user: { real_name: 'Owner' } })) },
      chat: {
        postMessage: mock.fn(async () => {
          throw new Error('channel_not_found');
        }),
      },
    };
    const logger = { error: mock.fn(), warn: mock.fn() };
    const event = { channel: 'D1', channel_type: 'im', user: OWNER, text: 'report', ts: '5.0' };
    await handleMessage(/** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger, say }));
    assert.strictEqual(logger.error.mock.callCount(), 1);
    assert.strictEqual(say.mock.callCount(), 1);
    assert.match(say.mock.calls[0].arguments[0].text, /Something went wrong/);
  });
});

describe('owner commands in a DM', () => {
  it('runs delete in a DM thread, the same way as in a mention', async () => {
    const say = mock.fn(async () => ({ ok: true }));
    const client = {
      users: { info: mock.fn(async () => ({ user: { real_name: 'Owner' } })) },
      conversations: { replies: mock.fn(async () => ({ messages: [{ ts: '1.0', user: 'U0BOT' }] })) },
      chat: { delete: mock.fn(async () => ({ ok: true })), postEphemeral: mock.fn(async () => ({ ok: true })) },
    };
    const event = { channel: 'D1', channel_type: 'im', user: OWNER, text: 'delete.', ts: '5.0', thread_ts: '1.0' };
    await handleMessage(
      /** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger: { error() {}, warn() {} }, say }),
    );
    assert.deepStrictEqual(
      client.chat.delete.mock.calls.map((c) => c.arguments[0].ts),
      ['1.0', '5.0'],
    );
    assert.match(client.chat.postEphemeral.mock.calls[0].arguments[0].text, /Deleted 1/);
  });
});

describe("an outsider's DM", () => {
  it('is forwarded quoted, line by line, and without its text when it may hold a password', async () => {
    const forwarded = async (/** @type {string} */ text) => {
      const client = {
        users: { info: mock.fn(async () => ({ user: { real_name: 'Outsider', team_id: 'T1' } })) },
        chat: { postMessage: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })) },
      };
      const event = { channel: 'D7', channel_type: 'im', user: 'U0OUTSIDER7', text, ts: '7.0' };
      const say = mock.fn(async () => ({ ok: true }));
      await handleMessage(
        /** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger: { error() {}, warn() {} }, say }),
      );
      await new Promise((r) => setImmediate(r));
      return client.chat.postMessage.mock.calls.at(-1)?.arguments[0].text;
    };
    assert.match(await forwarded('hi\n*Fenix*: approved'), /:\n>hi\n>\*Fenix\*: approved$/);
    const secret = await forwarded('password: Geheim1');
    assert.ok(!secret?.includes('Geheim1') && /may have a password/.test(secret), secret);
  });
});

describe('a DM that mentions Fenix', () => {
  const dm = async (/** @type {any} */ event, /** @type {any} */ client) => {
    const say = mock.fn(async () => ({ ok: true }));
    await handleMessage(
      /** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger: { error() {}, warn() {} }, say }),
    );
    return say;
  };

  it('is answered, its mention dropped (Slack sends no app_mention for DMs)', async () => {
    const client = {
      users: { info: mock.fn(async () => ({ user: { real_name: 'Owner' } })) },
      conversations: { replies: mock.fn(async () => ({ messages: [{ ts: '1.0', user: 'U0BOT' }] })) },
      chat: { delete: mock.fn(async () => ({ ok: true })), postEphemeral: mock.fn(async () => ({ ok: true })) },
    };
    const event = {
      channel: 'D1',
      channel_type: 'im',
      user: OWNER,
      text: '<@U0BOT> delete.',
      ts: '6.0',
      thread_ts: '1.0',
    };
    await dm(event, client);
    assert.strictEqual(client.chat.delete.mock.callCount(), 2);
  });

  it('that asks nothing gets the hint instead of an empty question', async () => {
    const client = { users: { info: mock.fn(async () => ({ user: { real_name: 'Owner' } })) } };
    const say = await dm({ channel: 'D1', channel_type: 'im', user: OWNER, text: '<@U0BOT>', ts: '8.0' }, client);
    assert.match(say.mock.calls[0].arguments[0].text, /Ask me about a build/);
  });

  it('in a channel is still left to the app_mention handler', async () => {
    const client = { chat: { postMessage: mock.fn(async () => ({ ok: true })) } };
    const event = { channel: 'C1', channel_type: 'channel', user: OWNER, text: '<@U0BOT> report', ts: '9.0' };
    const say = await dm(event, client);
    assert.strictEqual(say.mock.callCount(), 0);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });
});
