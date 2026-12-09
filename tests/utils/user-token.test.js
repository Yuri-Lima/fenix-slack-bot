import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

process.env.SLACK_USER_TOKEN = 'xoxp-owner';
const { userTokenOwner, withUserTokenFallback } = await import('../../utils/user-token.js');

const logger = { info: mock.fn() };
const client = /** @type {any} */ ({ auth: { test: mock.fn(async () => ({ user_id: 'U0OWNER' })) } });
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
    assert.deepStrictEqual(await withUserTokenFallback(client, read, /** @type {any} */ (logger)), { value: 'read' });
    assert.strictEqual(read.mock.callCount(), 1);
  });

  it('reads once more with the user token where the bot is not, and returns that token', async () => {
    const read = botCannot('channel_not_found');
    const got = await withUserTokenFallback(client, read, /** @type {any} */ (logger));
    assert.deepStrictEqual(got, { value: 'read', token: 'xoxp-owner' });
    assert.strictEqual(read.mock.calls[1].arguments[0], 'xoxp-owner');
  });

  it('uses the user token for its owner only when onlyFor is given', async () => {
    const forOwner = botCannot('not_in_channel');
    const got = await withUserTokenFallback(client, forOwner, /** @type {any} */ (logger), { onlyFor: 'U0OWNER' });
    assert.strictEqual(got.token, 'xoxp-owner');

    const forOther = botCannot('not_in_channel');
    await assert.rejects(
      withUserTokenFallback(client, forOther, /** @type {any} */ (logger), { onlyFor: 'U0ALLOWED' }),
      /not_in_channel/,
    );
    assert.strictEqual(forOther.mock.callCount(), 1, 'never read with the token of someone else');
  });

  it('does not retry other errors', async () => {
    const read = botCannot('ratelimited');
    await assert.rejects(withUserTokenFallback(client, read, /** @type {any} */ (logger)), /ratelimited/);
    assert.strictEqual(read.mock.callCount(), 1);
  });
});

describe('userTokenOwner', () => {
  it('asks Slack whose the token is once, and reuses the answer', async () => {
    assert.strictEqual(await userTokenOwner(client), 'U0OWNER');
    assert.strictEqual(await userTokenOwner(client), 'U0OWNER');
    assert.strictEqual(client.auth.test.mock.callCount(), 1);
    assert.strictEqual(client.auth.test.mock.calls[0].arguments[0].token, 'xoxp-owner');
  });
});
