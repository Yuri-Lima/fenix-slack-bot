import { authorizationByCode, listSignIns } from '../../mcp/oauth.js';
import { buildApprovalBlocks, connectionsList } from '../../views/mcp-oauth-approval-builder.js';
import { commandText } from './command-text.js';

// Owner commands for apps that sign in to Fenix's tools (mcp/oauth.js), run in code:
//   connect K7QM-2XWD   the sign-in whose browser shows this code, to approve or deny
//   connections         the apps signed in now, to sign out
// The answer always goes to the owner's DM with Fenix: its buttons act, and only they should see it.

const CONNECT_RE = /^connect\s+`?([A-Z2-9]{4}-[A-Z2-9]{4})`?$/i;

/**
 * The command when the text is one, else null.
 * @param {string} text - Message text with bot mentions stripped
 * @returns {{ code: string } | 'list' | null}
 */
export function parseConnectCommand(text) {
  const t = commandText(text);
  if (/^connections$/i.test(t)) return 'list';
  const code = CONNECT_RE.exec(t)?.[1];
  return code ? { code } : null;
}

/**
 * Run a connect command.
 * @param {object} args
 * @param {import('@slack/web-api').WebClient} args.client
 * @param {string} args.userId - the owner who sent it
 * @param {{ code: string } | 'list'} args.command
 * @param {boolean} args.inDm - sent in a DM with Fenix
 * @param {(text: string) => Promise<unknown>} args.reply
 * @returns {Promise<void>}
 */
export async function handleConnectCommand({ client, userId, command, inDm, reply }) {
  if (command !== 'list') {
    const request = authorizationByCode(command.code);
    if (!request) {
      await reply('No sign-in is waiting with that code. Codes last 5 minutes; start the connection again.');
      return;
    }
    await client.chat.postMessage({
      channel: userId,
      text: 'An app wants to connect to Fenix. Approve or deny it here.',
      blocks: buildApprovalBlocks(request),
    });
  } else {
    await client.chat.postMessage({ channel: userId, ...connectionsList(listSignIns()) });
  }
  if (!inDm) await reply('I sent it to you in a DM.');
}
