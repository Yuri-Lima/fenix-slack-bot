import {
  ACCESS_DENIED_MESSAGE,
  classifyInput,
  isAllowed,
  isAllowedNow,
  isBlocked,
  isOwner,
} from '../../utils/input-guard.js';
import { maskSecrets } from '../../utils/mask-secrets.js';
import { bareNameRequest, matchSaved, mayHoldPassword, parsePasswordRequest } from '../../utils/password-request.js';
import { passwordsEnabled, savedPasswords } from '../../utils/password-store.js';
import { isWorkspaceMember } from '../../utils/slack.js';
import { passwordList, savePrompt } from '../../views/password-builder.js';
import { commandText } from './command-text.js';

// Requests about saved passwords, answered in code before the input guard and the agent (no AI tokens), so the
// model never sees a password. Owners and allowed users save them; every full member of the workspace may ask for
// them, except people the input guard has blocked. The answer is only ever buttons: the password itself is shown
// in a window only the person who clicked sees (listeners/actions/password-buttons.js).
//
// Only a request for a saved password by its whole name, and for nothing else, gets a button. Any other request for
// a password is treated as a probe: refused here for owners, whom the input guard does not screen, and left to the
// input guard for everyone else (a warning, then a block). Nobody learns from it which names are saved.

export const PASSWORDS_OFF_MESSAGE =
  ':warning: Saving passwords is not set up yet. If you typed a password in that message, delete the message.';
export const MEMBERS_ONLY_MESSAGE = ':no_entry: Only full members of this workspace can ask for saved passwords.';

const PASSWORD_REFUSED_MESSAGE =
  ':no_entry: I only give out passwords that were saved with me, asked for by their full name and nothing else. That ' +
  'one is not saved (it may have expired), and I did not look anywhere else. Send `passwords` for the saved ones.';

/**
 * @param {{ name: string }[]} found
 * @returns {string}
 */
const askByName = (found) =>
  `Ask for a saved password by its name alone: ${found.map((p) => `\`password for ${p.name}\``).join(' or ')}`;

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
 * @param {{ warn: (message: string) => void }} args.logger
 * @param {(answer: { text: string, blocks?: import('@slack/types').KnownBlock[] }) => Promise<unknown>} args.reply -
 *   answers the person only (ephemeral in a channel)
 * @returns {Promise<boolean>} true when it was answered here; false leaves it to the input guard and the agent (for
 *   anyone but an owner, a request for a password never gets past the guard)
 */
export async function answerPasswordRequest({ client, event, botUserId, teamId, logger, reply }) {
  const userId = event.user ?? '';
  const text = commandText(event.text || '', botUserId);
  const saved = passwordsEnabled() ? savedPasswords() : [];
  const request =
    parsePasswordRequest(text) ??
    bareNameRequest(text, saved) ??
    // One typed in without asking: what masking does not take out must not reach the agent either
    (mayHoldPassword(maskSecrets(text)) ? { kind: /** @type {const} */ ('save') } : null);
  if (!request) return false;

  // Never left to the agent, whoever asks: the password may be typed in the message
  if (request.kind === 'save') {
    if (!isAllowedNow(userId)) await reply({ text: ACCESS_DENIED_MESSAGE });
    else await reply(passwordsEnabled() ? savePrompt() : { text: PASSWORDS_OFF_MESSAGE });
    return true;
  }
  if (isBlocked(userId) || !passwordsEnabled()) return false;

  if (request.kind === 'list') {
    if (!(await mayAskPasswords(client, userId, teamId))) await reply({ text: MEMBERS_ONLY_MESSAGE });
    else if (saved.length) await reply(passwordList(saved, 'Saved passwords'));
    else await reply({ text: 'No passwords are saved right now.' });
    return true;
  }

  const { found, rest, more } = matchSaved(request.text, saved);
  const probe = !found.length || more || classifyInput(rest).verdict !== 'clean';
  if (probe || !(await mayAskPasswords(client, userId, teamId))) {
    if (!isOwner(userId)) return false;
    logger.warn(`Password request refused: user=${userId}`);
    await reply({ text: PASSWORD_REFUSED_MESSAGE });
    return true;
  }
  await reply(rest ? { text: askByName(found) } : passwordList(found, 'Here you go'));
  return true;
}
