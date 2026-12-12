import { errorText } from '../../utils/helpers.js';
import { isOwner } from '../../utils/input-guard.js';

// The one shape of an owner's decision from DM buttons (approve or deny an MCP sign-in, send or discard an MCP
// draft): acknowledge, ignore anyone who is not an owner, decide, then replace the DM's buttons with the outcome.

/**
 * @typedef {Object} Decision
 * @property {import('@slack/bolt').ButtonAction} action - the button clicked (action_id, value)
 * @property {string} userId - the owner who clicked
 * @property {import('@slack/web-api').WebClient} client
 */

/**
 * A Bolt action handler for an owner's decision.
 * @param {string} what - names the DM in the error log, e.g. "MCP sign-in"
 * @param {(decision: Decision) => Promise<{ text: string, blocks: import('@slack/types').KnownBlock[] }>} decide -
 *   acts on the decision and returns the DM's new content
 * @returns {(args: import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs<import('@slack/bolt').BlockButtonAction>) => Promise<void>}
 */
export function ownerDecision(what, decide) {
  return async ({ ack, body, client, logger }) => {
    await ack();
    const userId = body.user.id;
    if (!isOwner(userId)) return;
    try {
      const message = await decide({ action: body.actions[0], userId, client });
      if (body.channel?.id && body.message?.ts) {
        await client.chat.update({ channel: body.channel.id, ts: body.message.ts, ...message });
      }
    } catch (e) {
      logger.error(`Failed to decide or update the ${what} message: ${errorText(e)}`);
    }
  };
}
