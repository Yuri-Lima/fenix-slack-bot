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

const ask = (/** @type {string} */ text, userId = 'U0OWNER') =>
  replyWithAgent(
    /** @type {any} */ ({
      text,
      client: {},
      channelId: 'C1',
      threadTs: '1.0',
      messageTs: '1.0',
      userId,
      userName: 'Dana',
      existingSessionId: sessionStore.getSession('C1', '1.0', userId),
      setStatus: async () => {},
      sayStream: () => ({ append: async () => {}, stop: async () => ({ ts: '1.1' }) }),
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
});
