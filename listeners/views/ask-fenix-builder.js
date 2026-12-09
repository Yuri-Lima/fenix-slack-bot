import { context, section } from './blocks.js';

// The "Ask Fenix" message shortcut's modal: one question about a message, from any conversation, even a DM Fenix
// cannot be added to. The answer goes to the asker's DM with Fenix; nothing is posted where the message is.

/** The message shortcut's callback_id (manifest.json). */
export const ASK_SHORTCUT = 'ask_fenix';
/** The question modal's callback_id, which the submit handler is registered for. */
export const ASK_MODAL_CALLBACK = 'ask_fenix_modal';
/** The question input's block and action IDs. */
export const ASK_BLOCK = 'ask_block';
export const ASK_INPUT = 'ask_input';
/** Characters a question may have (Slack's limit for a text input). */
const MAX_QUESTION_CHARS = 3000;

/**
 * Where the message is. It is all the modal keeps in `private_metadata`: the submit handler reads the messages
 * then, so no text is kept in the view.
 * @typedef {Object} AskSource
 * @property {string} channelId
 * @property {string} messageTs - the message the shortcut was used on
 * @property {string} threadTs - its thread, or '' when it is not in one
 */

const TITLE = { type: /** @type {const} */ ('plain_text'), text: 'Ask Fenix' };

/**
 * The question form.
 * @param {AskSource} source
 */
export function askModal(source) {
  return {
    type: /** @type {const} */ ('modal'),
    callback_id: ASK_MODAL_CALLBACK,
    private_metadata: JSON.stringify(source),
    title: TITLE,
    submit: { type: /** @type {const} */ ('plain_text'), text: 'Ask' },
    close: { type: /** @type {const} */ ('plain_text'), text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: ASK_BLOCK,
        label: { type: 'plain_text', text: 'What should Fenix do with this message?' },
        element: {
          type: 'plain_text_input',
          action_id: ASK_INPUT,
          multiline: true,
          max_length: MAX_QUESTION_CHARS,
          placeholder: { type: 'plain_text', text: 'e.g. Create a YouTrack ticket for this and assign it to Dennes' },
        },
      },
      context(
        'Fenix reads this message and its thread, and answers in your DM with Fenix. Nothing is posted here, and any change still waits for your Confirm.',
      ),
    ],
  };
}

/**
 * An Ask Fenix modal that only says something, such as who may use it.
 * @param {string} text - mrkdwn
 */
export function askNotice(text) {
  return {
    type: /** @type {const} */ ('modal'),
    title: TITLE,
    close: { type: /** @type {const} */ ('plain_text'), text: 'Close' },
    blocks: [section(text)],
  };
}
