import { DEFAULT_PRIORITY, DEFAULT_TYPE, ISSUE_TYPES, PRIORITIES } from '../../integrations/youtrack.js';
import { quote, section } from './blocks.js';

// The "Create YouTrack Ticket" message shortcut's modals: a notice while the conversation is gathered (or why not),
// then the form with a preview of it. The submit handler (youtrack-ticket-modal.js) reads the form with
// readTicketForm(), so the field IDs live here only.

/** The message shortcut's callback_id (manifest.json). */
export const YOUTRACK_SHORTCUT = 'create_youtrack_ticket';
/** The ticket modal's callback_id, which the submit handler is registered for. */
export const YOUTRACK_MODAL_CALLBACK = 'youtrack_ticket_modal';
/** The loading modal's callback_id; nothing is registered for it. */
const LOADING_CALLBACK = 'youtrack_ticket_modal_loading';

/** Each field's block and action IDs. */
const FIELDS = {
  summary: { block: 'summary_block', action: 'summary_input' },
  type: { block: 'type_block', action: 'type_select' },
  priority: { block: 'priority_block', action: 'priority_select' },
  extra: { block: 'extra_block', action: 'extra_input' },
};

const TITLE = { type: /** @type {const} */ ('plain_text'), text: 'Create YouTrack Ticket' };

/** @param {string} value */
const selectOption = (value) => ({ text: { type: /** @type {const} */ ('plain_text'), text: value }, value });

/**
 * A modal that only says something (an error, no access), with a Close button.
 * @param {string} text - Slack mrkdwn
 */
export const ticketNotice = (text) => ({
  type: /** @type {const} */ ('modal'),
  title: TITLE,
  close: { type: /** @type {const} */ ('plain_text'), text: 'Close' },
  blocks: [section(text)],
});

/** The modal shown while the conversation is gathered (to beat the 3 s trigger_id expiry). */
export const ticketLoading = () => ({
  ...ticketNotice(':hourglass_flowing_sand: Gathering context...'),
  callback_id: LOADING_CALLBACK,
});

/**
 * The ticket form: who wrote the conversation, a preview of it, and the ticket's fields.
 * @param {{ authorName: string, messageCount: number, fileCount: number, previewText: string }} preview
 * @param {string} privateMetadata - where the message is (TicketSource), as JSON
 */
export function ticketForm({ authorName, messageCount, fileCount, previewText }, privateMetadata) {
  const messages = messageCount > 1 ? ` (${messageCount} messages)` : '';
  const files = fileCount ? ` + ${fileCount} file${fileCount > 1 ? 's' : ''}` : '';
  return {
    type: /** @type {const} */ ('modal'),
    callback_id: YOUTRACK_MODAL_CALLBACK,
    private_metadata: privateMetadata,
    title: TITLE,
    submit: { type: /** @type {const} */ ('plain_text'), text: 'Create Ticket' },
    close: { type: /** @type {const} */ ('plain_text'), text: 'Cancel' },
    blocks: [
      section(`*From:* ${authorName}${messages}${files}\n\n${quote(previewText)}`),
      { type: 'divider' },
      {
        type: 'input',
        block_id: FIELDS.summary.block,
        element: {
          type: 'plain_text_input',
          action_id: FIELDS.summary.action,
          placeholder: { type: 'plain_text', text: 'Ticket title/summary' },
        },
        label: { type: 'plain_text', text: 'Summary' },
      },
      {
        type: 'input',
        block_id: FIELDS.type.block,
        element: {
          type: 'static_select',
          action_id: FIELDS.type.action,
          initial_option: selectOption(DEFAULT_TYPE),
          options: ISSUE_TYPES.map(selectOption),
        },
        label: { type: 'plain_text', text: 'Type' },
      },
      {
        type: 'input',
        block_id: FIELDS.priority.block,
        element: {
          type: 'static_select',
          action_id: FIELDS.priority.action,
          initial_option: selectOption(DEFAULT_PRIORITY),
          options: PRIORITIES.map(selectOption),
        },
        label: { type: 'plain_text', text: 'Priority' },
      },
      {
        type: 'input',
        block_id: FIELDS.extra.block,
        optional: true,
        element: {
          type: 'plain_text_input',
          action_id: FIELDS.extra.action,
          multiline: true,
          placeholder: { type: 'plain_text', text: 'Additional context (optional)' },
        },
        label: { type: 'plain_text', text: 'Extra Notes' },
      },
    ],
  };
}

/**
 * What the person filled in, from a submitted form's `view.state.values`.
 * @param {any} values
 * @returns {{ summary: string, type: string, priority: string, extra: string }}
 */
export function readTicketForm(values) {
  /** @param {{ block: string, action: string }} field */
  const element = (field) => values[field.block]?.[field.action];
  return {
    summary: element(FIELDS.summary)?.value || '',
    type: element(FIELDS.type)?.selected_option?.value || DEFAULT_TYPE,
    priority: element(FIELDS.priority)?.selected_option?.value || DEFAULT_PRIORITY,
    extra: element(FIELDS.extra)?.value || '',
  };
}
