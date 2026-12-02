import { parseEnd } from '../../utils/expiry.js';
import { errorText } from '../../utils/helpers.js';
import { isAllowed, isBlocked } from '../../utils/input-guard.js';
import { nameWords } from '../../utils/password-request.js';
import { passwordNamed, savePassword } from '../../utils/password-store.js';
import { endLabel } from '../../utils/time.js';
import { FROM_MESSAGE, INPUT, NAME_BLOCK, passwordNotice, UNTIL_BLOCK, VALUE_BLOCK } from './password-builder.js';

/** Letters, digits and plain punctuation, so a name is never a mention, link or formatting in a message. */
const NAME = /^[\p{L}\p{N}][\p{L}\p{N} .,:/()+-]*$/u;

/**
 * Save the password of a submitted form, for owners and allowed users. Problems are shown on the form's fields.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackViewMiddlewareArgs<import('@slack/bolt').ViewSubmitAction>} args
 * @returns {Promise<void>}
 */
export async function handlePasswordModal({ ack, body, logger }) {
  const userId = body.user.id;
  if (!isAllowed(userId) || isBlocked(userId)) {
    await ack();
    return;
  }
  const value = (/** @type {string} */ block) => body.view.state.values[block][INPUT].value ?? '';
  const name = value(NAME_BLOCK).trim().replace(/\s+/g, ' ');
  const password = value(VALUE_BLOCK);
  const end = parseEnd(value(UNTIL_BLOCK));

  /** @type {Record<string, string>} */
  const errors = {};
  if (!NAME.test(name)) errors[NAME_BLOCK] = 'Use letters, digits, spaces and . , : / ( ) + -';
  else if (!nameWords(name).length) errors[NAME_BLOCK] = 'Say what it is for, e.g. "staging database".';
  else if (passwordNamed(name)) {
    errors[NAME_BLOCK] = 'One is already saved under this name. Delete it first, or use another name.';
  }
  if (!password.trim()) errors[VALUE_BLOCK] = 'Enter the password.';
  if ('error' in end) errors[UNTIL_BLOCK] = end.error;
  if (Object.keys(errors).length || 'error' in end) {
    await ack({ response_action: 'errors', errors });
    return;
  }

  let text = `:lock: *${name}* is saved until ${endLabel(end.until)}, then deleted. Ask for it with \`password for ${name}\`.`;
  if (body.view.private_metadata === FROM_MESSAGE) {
    text += '\n:warning: The message you saved it from still shows it: delete that message.';
  }
  try {
    savePassword({ name, password, savedBy: userId, until: end.until });
    logger.info(`Password saved: "${name}" by ${userId} until ${end.until.toISOString()}`);
  } catch (e) {
    logger.error(`Saving a password failed: ${errorText(e)}`);
    text = ':warning: The password could not be saved. Nothing was kept.';
  }
  await ack({ response_action: 'update', view: passwordNotice(text) });
}
