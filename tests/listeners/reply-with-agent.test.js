import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

/** @type {any[]} */
const asked = [];
/** @type {any} */
let next = {};
mock.module('../../agent/fenix.js', {
  namedExports: {
    runFenixAgent: async (/** @type {any[]} */ ...args) => {
      asked.push(args);
      return {
        responseText: 'ok',
        sessionId: 's1',
        threadTotals: null,
        usage: { models: {}, tools: {}, costUsd: 0 },
        ...next,
      };
    },
  },
});
const { replyWithAgent } = await import('../../listeners/reply-with-agent.js');
const { sessionStore } = await import('../../thread-context/index.js');

const ask = (/** @type {string} */ text, userId = 'U0OWNER', extra = {}) =>
  replyWithAgent(
    /** @type {any} */ ({
      text,
      client: { token: 'xoxb-bot' },
      channelId: 'C1',
      threadTs: '1.0',
      messageTs: '1.0',
      userId,
      userName: 'Dana',
      existingSessionId: sessionStore.getSession('C1', '1.0', userId),
      setStatus: async () => {},
      sayStream: () => ({ append: async () => {}, stop: async () => ({ ts: '1.1' }) }),
      ...extra,
    }),
  );

describe('replyWithAgent', () => {
  it('sends the question without its secrets', async () => {
    await ask('why does db login fail with password=Geheim1 ?');
    assert.match(asked.at(-1)[0], /password=\[redacted\]/);
  });

  it('keeps one session per person, with the replies it wrote, and drops one that can no longer run', async () => {
    await ask('hi', 'U0ALLOWED');
    assert.strictEqual(asked.at(-1)[1], undefined, "not the owner's session");
    await ask('and now?');
    assert.strictEqual(asked.at(-1)[1], 's1');
    assert.deepStrictEqual([...sessionStore.getKnown('C1', '1.0', 'U0OWNER').replies], ['1.1']);
    next = {
      sessionId: null,
      usage: { models: {}, tools: {}, costUsd: 0, outcome: 'error', error: 'error_during_execution' },
    };
    await ask('again');
    assert.strictEqual(sessionStore.getSession('C1', '1.0', 'U0OWNER'), null);
    assert.strictEqual(sessionStore.getSession('C1', '1.0', 'U0ALLOWED'), 's1');
  });

  it('answers even when Slack refuses the reaction and the status', async () => {
    next = {};
    const add = mock.fn(async () => {
      throw new Error('ratelimited');
    });
    const refused = {
      client: { token: 'xoxb-bot', reactions: { add } },
      acknowledge: true,
      setStatus: async () => {
        throw new Error('missing_scope');
      },
    };
    const before = asked.length;
    await ask('why is it red?', 'U0OWNER', refused);
    assert.deepStrictEqual(add.mock.calls[0].arguments, [{ channel: 'C1', timestamp: '1.0', name: 'eyes' }]);
    assert.strictEqual(asked.length, before + 1);
    await ask('and now?', 'U0OWNER', { ...refused, acknowledge: false });
    assert.strictEqual(add.mock.callCount(), 1, 'only the question that starts a conversation');
  });

  it('quotes the messages of the source before the question, their files downloaded with its token', async (t) => {
    next = {};
    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(PNG));
    const file = { name: 'shot.png', mimetype: 'image/png', size: 16, url_private: 'https://files.slack.com/shot.png' };
    await ask('make a ticket', 'U0OWNER', {
      channelId: 'D0FENIX',
      threadTs: '2.0',
      messageTs: '2.0',
      existingSessionId: null,
      source: { text: '[Slack messages for context] pool exhausted', files: [file], token: 'xoxp-owner' },
    });
    const [prompt, , , options] = asked.at(-1);
    assert.match(
      prompt,
      /^\[Slack messages for context\] pool exhausted\n\nmake a ticket\n\n\[Attached files, in order: shot\.png\]$/,
    );
    assert.deepStrictEqual(
      options.attachments.map((/** @type {any} */ a) => a.name),
      ['shot.png'],
    );
    assert.strictEqual(fetchMock.mock.calls[0].arguments[1].headers.Authorization, 'Bearer xoxp-owner');
  });
});
