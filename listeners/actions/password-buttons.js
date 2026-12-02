import { errorText } from '../../utils/helpers.js';
import { isAllowed, isBlocked, isOwner } from '../../utils/input-guard.js';
import { deletePassword, findPassword, openPassword, passwordsEnabled } from '../../utils/password-store.js';
import { MEMBERS_ONLY_MESSAGE, mayAskPasswords, PASSWORDS_OFF_MESSAGE } from '../events/password-request.js';
import { passwordModal, passwordNotice, saveModal } from '../views/password-builder.js';

// The buttons of saved passwords: open the form, show one, delete one. A message can be older than what it offers
// and anyone who sees it can click, so every click checks again who it is and whether the password still exists.
// Who was shown or deleted which one is logged by name and user ID, never the password.

const GONE = 'That password expired or was deleted.';
const NOT_YOURS = ':no_entry: Only people who may ask Fenix can save passwords.';

/**
 * Whether someone may delete a password early: who saved it, or an owner.
 * @param {import('../../utils/password-store.js').SavedPassword} entry
 * @param {string} userId
 */
const mayDelete = (entry, userId) => entry.savedBy === userId || isOwner(userId);

/**
 * Open the form to save a password.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handlePasswordSave({ ack, body, client, logger }) {
  await ack();
  try {
    const b = /** @type {any} */ (body);
    const may = isAllowed(b.user.id) && !isBlocked(b.user.id);
    const view = !may
      ? passwordNotice(NOT_YOURS)
      : passwordsEnabled()
        ? saveModal()
        : passwordNotice(PASSWORDS_OFF_MESSAGE);
    await client.views.open({ trigger_id: b.trigger_id, view });
  } catch (e) {
    logger.error(`Opening the password form failed: ${errorText(e)}`);
  }
}

/**
 * Show a password in a window only the person who clicked sees.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handlePasswordShow({ ack, body, client, context, logger }) {
  await ack();
  const b = /** @type {any} */ (body);
  const userId = b.user.id;
  const open = (/** @type {import('@slack/types').ModalView} */ view) =>
    client.views.open({ trigger_id: b.trigger_id, view });
  try {
    if (!(await mayAskPasswords(client, userId, context.teamId))) {
      await open(passwordNotice(MEMBERS_ONLY_MESSAGE));
      return;
    }
    const entry = findPassword(b.actions[0].value);
    if (!entry) {
      await open(passwordNotice(GONE));
      return;
    }
    /** @type {string} */
    let password;
    try {
      password = openPassword(entry);
    } catch (e) {
      logger.error(`Saved password ${entry.id} cannot be decrypted: ${errorText(e)}`);
      await open(passwordNotice(':warning: That password can no longer be read. Ask for it to be saved again.'));
      return;
    }
    await open(passwordModal(entry, password, mayDelete(entry, userId)));
    logger.info(`Saved password shown: "${entry.name}" to ${userId}`);
  } catch (e) {
    logger.error(`Showing a saved password failed: ${errorText(e)}`);
  }
}

/**
 * Delete a password before its end.
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackActionMiddlewareArgs} args
 * @returns {Promise<void>}
 */
export async function handlePasswordDelete({ ack, body, client, logger }) {
  await ack();
  try {
    const b = /** @type {any} */ (body);
    const entry = findPassword(b.actions[0].value);
    if (entry && !mayDelete(entry, b.user.id)) return;
    if (entry) {
      deletePassword(entry.id);
      logger.info(`Saved password deleted: "${entry.name}" by ${b.user.id}`);
    }
    const text = entry ? `:wastebasket: *${entry.name}* was deleted.` : GONE;
    await client.views.update({ view_id: b.view.id, view: passwordNotice(text) });
  } catch (e) {
    logger.error(`Deleting a saved password failed: ${errorText(e)}`);
  }
}
