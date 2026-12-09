// The one way Fenix reads Slack as a person: with the user token an owner installed (SLACK_USER_TOKEN, or
// ~/.slack_user_token), and only where the bot itself cannot read, such as a DM between two people. The token
// reads whatever its owner can, so it is used only when the person asking is its owner: every read names them.
import { cachedFor } from './cache.js';
import { errorText } from './helpers.js';
import { HOUR_MS } from './time.js';
import { createTokenReader } from './tokens.js';

/** The user token, or null when none is set. */
export const getSlackUserToken = createTokenReader('SLACK_USER_TOKEN', '.slack_user_token');

/** Slack errors that mean the bot cannot read a conversation that a person's token may read. */
const NO_BOT_ACCESS = new Set(['channel_not_found', 'not_in_channel']);

/** @type {(() => Promise<string | null>) | null} */
let loadOwner = null;

/**
 * The Slack ID of the person the user token belongs to, or null when there is no token.
 * @param {import('@slack/web-api').WebClient} client
 * @returns {Promise<string | null>}
 */
export function userTokenOwner(client) {
  loadOwner ??= cachedFor(HOUR_MS, async () => {
    const token = getSlackUserToken();
    return token ? ((await client.auth.test({ token })).user_id ?? null) : null;
  });
  return loadOwner();
}

/**
 * Run a Slack read with the bot token, and once more with the user token when the bot cannot see the
 * conversation and the token is the asker's own.
 * @template T
 * @param {import('@slack/web-api').WebClient} client
 * @param {(token?: string) => Promise<T>} read - the call, given the token to use (none means the bot's)
 * @param {import('@slack/bolt').Logger} logger
 * @param {string} askerId - who the read is for; the user token reads only when it is theirs
 * @returns {Promise<{ value: T, token?: string }>} token: the user token, when it was the one that read
 */
export async function withUserTokenFallback(client, read, logger, askerId) {
  try {
    return { value: await read() };
  } catch (err) {
    const token = getSlackUserToken();
    if (!token || !NO_BOT_ACCESS.has(errorText(err))) throw err;
    if (!askerId || (await userTokenOwner(client)) !== askerId) throw err;
    logger.info('Bot token cannot read the conversation, retrying with the user token');
    return { value: await read(token), token };
  }
}
