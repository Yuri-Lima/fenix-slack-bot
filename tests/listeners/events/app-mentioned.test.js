import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import { handleAppMentioned } from '../../../listeners/events/app-mentioned.js';

/** A mention from the owner, posted by an app when `botId` is given. */
async function mention(/** @type {string} */ text, /** @type {string | undefined} */ botId) {
  const client = {
    users: { info: mock.fn(async () => ({ user: { real_name: 'Owner' } })) },
    chat: { postMessage: mock.fn(async () => ({ ok: true })), postEphemeral: mock.fn(async () => ({ ok: true })) },
  };
  const say = mock.fn(async () => ({ ok: true }));
  const event = {
    channel: 'C1',
    user: 'U0OWNER',
    text: `<@U0BOT> ${text}`,
    ts: '1.0',
    ...(botId && { bot_id: botId }),
  };
  await handleAppMentioned(
    /** @type {any} */ ({ client, context: { botUserId: 'U0BOT' }, event, logger: { error() {}, warn() {} }, say }),
  );
  return client.chat.postMessage.mock.callCount() + client.chat.postEphemeral.mock.callCount() + say.mock.callCount();
}

describe('handleAppMentioned', () => {
  it("answers a person's command, and ignores the same posted by an app with their token", async () => {
    assert.strictEqual(await mention('limits', undefined), 1);
    assert.strictEqual(await mention('limits', 'B0APP'), 0);
  });
});
