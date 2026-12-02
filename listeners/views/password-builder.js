import { END_FORMS } from '../../utils/expiry.js';
import { endLabel } from '../../utils/time.js';
import { context, section } from './blocks.js';

// What Fenix shows about saved passwords: the button that opens the form, the list to choose from, the form, and
// the window with a password. Only passwordModal() holds a password, and only the person who clicked sees it.

/** @typedef {import('@slack/types').KnownBlock} Block */
/** @typedef {import('../../utils/password-store.js').SavedPassword} SavedPassword */

export const PASSWORD_SAVE_ACTION = 'password_save';
export const PASSWORD_SHOW_ACTION = 'password_show';
export const PASSWORD_DELETE_ACTION = 'password_delete';
export const PASSWORD_SHORTCUT = 'save_password';
export const PASSWORD_MODAL_CALLBACK = 'password_save_modal';

/** Passwords shown in one list; Slack allows 50 blocks in a message. */
const MAX_LISTED = 40;
const NAME_MAX = 60;
const PASSWORD_MAX = 2000;

/** The form's private_metadata when it was opened on a message, which still shows the password. */
export const FROM_MESSAGE = 'message';

/** The form's blocks and inputs, read again on submit. */
export const NAME_BLOCK = 'password_name';
export const VALUE_BLOCK = 'password_value';
export const UNTIL_BLOCK = 'password_until';
export const INPUT = 'input';

/** @param {string} text */
const plain = (text) => ({ type: /** @type {const} */ ('plain_text'), text });

/** @param {SavedPassword} p */
const untilOf = (p) => endLabel(new Date(p.until));

/**
 * The reply to "save a password": a button that opens the form.
 * @returns {{ text: string, blocks: Block[] }}
 */
export function savePrompt() {
  const text =
    ':closed_lock_with_key: Type the password in the form, not in a message. If you already typed it in a message, delete that message.';
  return {
    text,
    blocks: [
      section(text),
      {
        type: 'actions',
        elements: [
          { type: 'button', style: 'primary', action_id: PASSWORD_SAVE_ACTION, text: plain('Save a password') },
        ],
      },
    ],
  };
}

/**
 * Saved passwords to choose from, each with a Show button.
 * @param {SavedPassword[]} saved
 * @param {string} lead - the line above them
 * @returns {{ text: string, blocks: Block[] }}
 */
export function passwordList(saved, lead) {
  const more = saved.length - MAX_LISTED;
  return {
    text: lead,
    blocks: [
      section(`:key: ${lead}`),
      ...saved.slice(0, MAX_LISTED).map(
        (p) =>
          /** @type {Block} */ ({
            ...section(`*${p.name}*\nUntil ${untilOf(p)}, saved by <@${p.savedBy}>`),
            accessory: { type: 'button', action_id: PASSWORD_SHOW_ACTION, value: p.id, text: plain('Show') },
          }),
      ),
      ...(more > 0 ? [context(`${more} more; ask for one by name.`)] : []),
      context('Show opens it in a window only you see.'),
    ],
  };
}

/**
 * @param {Block[]} blocks
 * @param {string} title
 */
const modal = (blocks, title) => ({
  type: /** @type {const} */ ('modal'),
  title: plain(title),
  close: plain('Close'),
  blocks,
});

/**
 * The form to save a password.
 * @param {string} [messageText] - the message it was opened on, filled in as the password when it can be one
 * @returns {import('@slack/types').ModalView}
 */
export function saveModal(messageText) {
  const fill = messageText && messageText.length <= PASSWORD_MAX && !messageText.includes('\n') ? messageText : '';
  return {
    ...modal(
      [
        {
          type: 'input',
          block_id: NAME_BLOCK,
          label: plain('Name'),
          hint: plain('What people ask for, e.g. "staging database". Everyone can see the name.'),
          element: { type: 'plain_text_input', action_id: INPUT, max_length: NAME_MAX },
        },
        {
          type: 'input',
          block_id: VALUE_BLOCK,
          label: plain('Password'),
          ...(fill && { hint: plain('Taken from the message: leave only the password.') }),
          element: {
            type: 'plain_text_input',
            action_id: INPUT,
            max_length: PASSWORD_MAX,
            ...(fill && { initial_value: fill }),
          },
        },
        {
          type: 'input',
          block_id: UNTIL_BLOCK,
          label: plain('Keep until'),
          hint: plain(`Deleted after that. Use ${END_FORMS}.`),
          element: { type: 'plain_text_input', action_id: INPUT, initial_value: '1d' },
        },
        context('Until then, every full member of this workspace can ask Fenix for it.'),
      ],
      'Save a password',
    ),
    callback_id: PASSWORD_MODAL_CALLBACK,
    submit: plain('Save'),
    private_metadata: messageText === undefined ? '' : FROM_MESSAGE,
  };
}

/**
 * A window that only says something: saved, expired, deleted, or why not.
 * @param {string} text - mrkdwn
 */
export const passwordNotice = (text) => modal([section(text)], 'Saved passwords');

/**
 * The window with a password. It is literal text (rich text), so no character in it is changed or formatted.
 * @param {SavedPassword} entry
 * @param {string} password
 * @param {boolean} mayDelete
 */
export function passwordModal(entry, password, mayDelete) {
  /** @type {Block[]} */
  const blocks = [
    section(`*${entry.name}*`),
    {
      type: 'rich_text',
      elements: [{ type: 'rich_text_preformatted', border: 0, elements: [{ type: 'text', text: password }] }],
    },
    context(`Until ${untilOf(entry)}, saved by <@${entry.savedBy}>`),
  ];
  if (mayDelete) {
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          style: 'danger',
          action_id: PASSWORD_DELETE_ACTION,
          value: entry.id,
          text: plain('Delete now'),
          confirm: {
            title: plain('Delete this password?'),
            text: plain('Nobody can ask for it anymore. This cannot be undone.'),
            confirm: plain('Delete'),
            deny: plain('Keep'),
          },
        },
      ],
    });
  }
  return modal(blocks, 'Saved password');
}
