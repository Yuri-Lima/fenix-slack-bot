import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

process.env.SLACK_USER_TOKEN = 'xoxp-owner';
const { ownUserToken, withUserTokenFallback } = await import('../../utils/user-token.js');

const logger = { info: mock.fn() };
const client = /** @type {any} */ ({
  auth: { test: mock.fn(async () => ({ user_id: 'U0OWNER', response_metadata: { scopes: ['im:history'] } })) },
});
/** A Slack platform error with its code, as the web API client throws it. @param {string} code */
const slackError = (code) => Object.assign(new Error(`An API error occurred: ${code}`), { data: { error: code } });
/** A read the bot token fails with `code`, and any other token passes. @param {string} code */
const botCannot = (code) =>
  mock.fn(async (/** @type {string | undefined} */ token) => {
    if (!token) throw slackError(code);
    return 'read';
  });

describe('withUserTokenFallback', () => {
  it('reads with the bot token when it can, and says so', async () => {
    const read = mock.fn(async () => 'read');
    const got = await withUserTokenFallback(client, read, /** @type {any} */ (logger), 'U0OWNER');
    assert.deepStrictEqual(got, { value: 'read' });
    assert.strictEqual(read.mock.callCount(), 1);
  });

  it('reads once more with the user token where the bot is not, for its owner, and returns that token', async () => {
    const read = botCannot('channel_not_found');
    const got = await withUserTokenFallback(client, read, /** @type {any} */ (logger), 'U0OWNER');
    assert.deepStrictEqual(got, { value: 'read', token: 'xoxp-owner' });
    assert.strictEqual(read.mock.calls[1].arguments[0], 'xoxp-owner');
  });

  it('never reads with the user token for anyone but its owner, or for nobody named', async () => {
    for (const asker of ['U0ALLOWED', '']) {
      const read = botCannot('not_in_channel');
      await assert.rejects(withUserTokenFallback(client, read, /** @type {any} */ (logger), asker), /not_in_channel/);
      assert.strictEqual(read.mock.callCount(), 1, `read once, with the bot token, for ${asker || 'nobody'}`);
    }
  });

  it('does not retry other errors', async () => {
    const read = botCannot('ratelimited');
    await assert.rejects(withUserTokenFallback(client, read, /** @type {any} */ (logger), 'U0OWNER'), /ratelimited/);
    assert.strictEqual(read.mock.callCount(), 1);
  });
});

describe('ownUserToken', () => {
  it('gives the token to its owner alone, and only for what it may do', async () => {
    assert.strictEqual(await ownUserToken(client, 'U0OWNER'), 'xoxp-owner');
    assert.strictEqual(await ownUserToken(client, 'U0OWNER', 'im:history'), 'xoxp-owner');
    assert.strictEqual(await ownUserToken(client, 'U0OWNER', 'users.profile:write'), null);
    assert.strictEqual(await ownUserToken(client, 'U0ALLOWED'), null);
  });

  it('asks Slack whose the token is once, and reuses the answer', () => {
    assert.strictEqual(client.auth.test.mock.callCount(), 1);
    assert.strictEqual(client.auth.test.mock.calls[0].arguments[0].token, 'xoxp-owner');
  });
});
