import { ACCESS_DENIED_MESSAGE, isAllowed, isBlocked, isOwner } from '../../utils/input-guard.js';
import { findByName, parsePasswordRequest } from '../../utils/password-request.js';
import { passwordsEnabled, savedPasswords } from '../../utils/password-store.js';
import { isWorkspaceMember } from '../../utils/slack.js';
import { passwordList, savePrompt } from '../views/password-builder.js';
import { commandText } from './command-text.js';

// Requests about saved passwords, answered in code before the input guard and the agent (no AI tokens), so the
// model never sees a password. Owners and allowed users save them; every full member of the workspace may ask for
// them, except people the input guard has blocked. The answer is only ever buttons: the password itself is shown
// in a window only the person who clicked sees (listeners/actions/password-buttons.js).

export const PASSWORDS_OFF_MESSAGE =
  ':warning: Saving passwords is not set up yet. If you typed a password in that message, delete the message.';
export const MEMBERS_ONLY_MESSAGE = ':no_entry: Only full members of this workspace can ask for saved passwords.';

/**
 * Whether someone may ask for saved passwords. Asks Slack for anyone who is not an owner or allowed user.
 * @param {import('@slack/web-api').WebClient} client
 * @param {string} userId
 * @param {string | undefined} teamId - the workspace
 * @returns {Promise<boolean>}
 */
export async function mayAskPasswords(client, userId, teamId) {
  if (isBlocked(userId)) return false;
  return isAllowed(userId) || (await isWorkspaceMember(client, userId, teamId));
}

/**
 * Answer a message about saved passwords.
 * @param {object} args
 * @param {import('@slack/web-api').WebClient} args.client
 * @param {{ user?: string, text?: string }} args.event
 * @param {string} [args.botUserId] - Fenix's user ID, whose mention is not part of the request
 * @param {string} [args.teamId]
 * @param {(answer: { text: string, blocks?: import('@slack/types').KnownBlock[] }) => Promise<unknown>} args.reply -
 *   answers the person only (ephemeral in a channel)
 * @returns {Promise<boolean>} true when it was answered here; false leaves it to the input guard and the agent
 */
export async function answerPasswordRequest({ client, event, botUserId, teamId, reply }) {
  const userId = event.user ?? '';
  const request = parsePasswordRequest(commandText(event.text || '', botUserId));
  if (!request) return false;

  // Never left to the agent, whoever asks: the password may be typed in the message
  if (request.kind === 'save') {
    if (!isAllowed(userId) || isBlocked(userId)) await reply({ text: ACCESS_DENIED_MESSAGE });
    else await reply(passwordsEnabled() ? savePrompt() : { text: PASSWORDS_OFF_MESSAGE });
    return true;
  }
  if (isBlocked(userId) || !passwordsEnabled()) return false;

  const saved = savedPasswords();
  const found = request.kind === 'list' ? saved : findByName(request, saved);
  // Not the name of one: the agent can still answer an owner; for anyone else a long text is the input guard's
  if (!found.length && request.kind === 'show' && (isOwner(userId) || !request.short)) return false;
  if (!(await mayAskPasswords(client, userId, teamId))) {
    await reply({ text: MEMBERS_ONLY_MESSAGE });
    return true;
  }
  if (found.length) await reply(passwordList(found, request.kind === 'list' ? 'Saved passwords' : 'Here you go'));
  else if (!saved.length) await reply({ text: 'No passwords are saved right now.' });
  else await reply(passwordList(saved, 'No saved password has that name (it may have expired). These are saved:'));
  return true;
}
