import { confirmMessage } from '../../listeners/views/confirm-builder.js';
import { textResult, toolError } from '../../utils/helpers.js';
import { ACTION_TTL_SEC, dropAction, holdAction } from '../../utils/pending-actions.js';

// The one way an agent tool changes anything outside its thread: not when the model calls it, but when the person
// the agent works for clicks Confirm under the exact change (listeners/actions/confirm-buttons.js).

/**
 * @typedef {Object} ConfirmDeps
 * @property {import('@slack/web-api').WebClient} client
 * @property {string} channelId
 * @property {string} threadTs
 * @property {string} userId - who the agent works for
 */

/**
 * A tool as tool() of the SDK makes it, whatever its arguments.
 * @typedef {{ name: string, description: string, inputSchema: any, handler: (args: any, extra: any) => Promise<any> }} AgentTool
 */

/** Marks a tool made by confirmed(), so the safety gate can tell it from one that changes things itself. */
const CONFIRMED = Symbol('confirmed');

/**
 * Whether a tool's changes wait for a click (it was made by confirmed()).
 * @param {AgentTool} tool
 * @returns {boolean}
 */
export const isConfirmed = (tool) => /** @type {any} */ (tool)[CONFIRMED] === true;

/**
 * A tool whose changes wait for a click.
 * @param {AgentTool} tool
 * @param {(args: any) => Promise<{ what: string, args?: any } | { error: string } | null>} describe - the exact change
 *   (mrkdwn, escaped) for these arguments, why it cannot be made, or null when they change nothing (a listing); `args`
 *   are the arguments to run with, where they were resolved to what is shown (which files)
 * @param {ConfirmDeps} deps
 * @param {(userId: string) => boolean} may - who may make the change, checked on the click
 * @returns {AgentTool}
 */
export function confirmed(tool, describe, deps, may) {
  /** @type {AgentTool & { [CONFIRMED]: true }} */
  const wrapped = {
    ...tool,
    [CONFIRMED]: true,
    description:
      `${tool.description} Nothing is changed by the call itself: Fenix shows the person the exact change with a ` +
      'Confirm button. Do not ask them to confirm in text first.',
    handler: async (/** @type {any} */ args, /** @type {any} */ extra) => {
      try {
        const change = await describe(args);
        if (!change) return tool.handler(args, extra);
        if ('error' in change) return textResult(change.error, true);
        const held = holdAction({
          userId: deps.userId,
          name: tool.name,
          what: change.what,
          may,
          run: () => tool.handler(change.args ?? args, {}),
        });
        if (!held) return textResult('Too many changes are already waiting for this person to confirm.', true);
        try {
          await deps.client.chat.postMessage({
            channel: deps.channelId,
            thread_ts: deps.threadTs,
            unfurl_links: false,
            ...confirmMessage(held),
          });
        } catch (e) {
          dropAction(held.id);
          throw e;
        }
        return textResult(
          'Not done yet. Fenix posted the exact change in this thread with Confirm and Cancel buttons; it happens when ' +
            `the person clicks Confirm (within ${ACTION_TTL_SEC / 60} minutes). Tell them in one line that it waits for ` +
            'their click, and never say it is done. The result will be in the thread.',
        );
      } catch (e) {
        return toolError('Could not ask for confirmation', e);
      }
    },
  };
  return wrapped;
}
