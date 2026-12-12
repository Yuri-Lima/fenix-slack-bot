import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { slackSurface } from '../../chat/slack.js';

const client = () =>
  /** @type {any} */ ({
    reactions: { add: mock.fn(async () => ({ ok: true })) },
    chat: { postMessage: mock.fn(async () => ({ ok: true })) },
  });

describe('slackSurface', () => {
  it('reacts on the question and marks the thread resolved on its first message', async () => {
    const c = client();
    const surface = slackSurface({ client: c, channelId: 'C1', threadTs: '1.0', messageTs: '1.5' });
    await surface.react('wrench');
    await surface.markResolved();
    assert.deepStrictEqual(
      c.reactions.add.mock.calls.map((/** @type {any} */ call) => call.arguments[0]),
      [
        { channel: 'C1', timestamp: '1.5', name: 'wrench' },
        { channel: 'C1', timestamp: '1.0', name: 'white_check_mark' },
      ],
    );
  });

  it('posts a confirmation in the thread with its buttons', async () => {
    const c = client();
    const surface = slackSurface({ client: c, channelId: 'C1', threadTs: '1.0', messageTs: '1.5' });
    await surface.postConfirm(
      /** @type {any} */ ({ id: 'a1', userId: 'U1', name: 'tool', what: 'Do *this*', expiresAt: 0 }),
    );
    const posted = c.chat.postMessage.mock.calls[0].arguments[0];
    assert.strictEqual(posted.channel, 'C1');
    assert.strictEqual(posted.thread_ts, '1.0');
    assert.ok(posted.blocks.some((/** @type {any} */ b) => b.type === 'actions'));
  });

  it('is direct only in a DM', () => {
    const at = (/** @type {string} */ channelId) =>
      slackSurface({ client: client(), channelId, threadTs: '1.0', messageTs: '1.0' }).direct;
    assert.deepStrictEqual([at('D1'), at('C1'), at('G1')], [true, false, false]);
  });
});
