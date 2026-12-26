// The one way Fenix acts in Slack as a person: with the user token an owner installed (SLACK_USER_TOKEN, or
// ~/.slack_user_token), and only for what the bot itself cannot do: read a conversation it is not in, such as a DM
// between two people, and change its owner's status (utils/slack-status.js). The token can do whatever its owner can, so
// it is used only when the person asking is its owner: every use names them.
import { cachedFor } from './cache.js';
import { errorText } from './helpers.js';
import { HOUR_MS } from './time.js';
import { createTokenReader } from './tokens.js';

/** The user token, or null when none is set. */
const getSlackUserToken = createTokenReader('SLACK_USER_TOKEN', '.slack_user_token');

/** Slack errors that mean the bot cannot read a conversation that a person's token may read. */
const NO_BOT_ACCESS = new Set(['channel_not_found', 'not_in_channel']);

/** @type {(() => Promise<{ userId: string | null, scopes: string[] }>) | null} */
let loadOwner = null;

/** Whose the token is and what it may do, asked of Slack at most once an hour. @param {import('@slack/web-api').WebClient} client */
function tokenInfo(client) {
  loadOwner ??= cachedFor(HOUR_MS, async () => {
    const token = getSlackUserToken();
    if (!token) return { userId: null, scopes: [] };
    const { user_id: userId = null, response_metadata: meta } = await client.auth.test({ token });
    return { userId, scopes: meta?.scopes ?? [] };
  });
  return loadOwner();
}

/**
 * The user token, when it is this person's own and may do what it is for.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId - who it is used for
 * @param {string} [scope] - the permission it needs
 * @returns {Promise<string | null>}
 */
export async function ownUserToken(client, userId, scope) {
  const owner = await tokenInfo(client);
  if (!userId || owner.userId !== userId || (scope && !owner.scopes.includes(scope))) return null;
  return getSlackUserToken();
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
    if (!NO_BOT_ACCESS.has(errorText(err))) throw err;
    const token = await ownUserToken(client, askerId);
    if (!token) throw err;
    logger.info('Bot token cannot read the conversation, retrying with the user token');
    return { value: await read(token), token };
  }
}
