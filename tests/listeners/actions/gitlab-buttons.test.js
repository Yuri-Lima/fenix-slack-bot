import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { handleGitlabMute } from '../../../listeners/actions/gitlab-buttons.js';
import { isMuted } from '../../../utils/gitlab-notify-store.js';

describe('handleGitlabMute', () => {
  it('turns the messages off and on for whoever clicked', async () => {
    const client = { chat: { postMessage: mock.fn(async () => ({})) } };
    const click = (value) =>
      handleGitlabMute(
        /** @type {any} */ ({
          ack: async () => {},
          body: { user: { id: 'U0DANA' }, channel: { id: 'D1' }, message: { ts: '1.0' }, actions: [{ value }] },
          client,
          logger: { error: mock.fn() },
        }),
      );
    await click('off:');
    assert.strictEqual(isMuted('U0DANA'), true);
    assert.strictEqual(isMuted('U0OTHER'), false);
    const answer = /** @type {any} */ (client.chat.postMessage.mock.calls[0]).arguments[0];
    assert.strictEqual(answer.thread_ts, '1.0');
    assert.strictEqual(answer.blocks[1].elements[0].value, 'on:');
    await click('on:');
    assert.strictEqual(isMuted('U0DANA'), false);

    await click('off:john.d');
    assert.strictEqual(isMuted('U0DANA'), false);
    assert.strictEqual(isMuted('U0DANA', 'john.d'), true);
    const about = /** @type {any} */ (client.chat.postMessage.mock.calls[2]).arguments[0];
    assert.match(about.text, /of john\.d any more/);
    assert.strictEqual(about.blocks[1].elements[0].value, 'on:john.d');
  });
});
