import assert from 'node:assert';
import { describe, it } from 'node:test';
import { DEFAULT_PRIORITY, DEFAULT_TYPE } from '../../../integrations/youtrack.js';
import {
  readTicketForm,
  ticketForm,
  YOUTRACK_MODAL_CALLBACK,
} from '../../../listeners/views/youtrack-ticket-builder.js';

describe('ticketForm / readTicketForm', () => {
  it('reads back what was filled in the form it builds', () => {
    const form = ticketForm({ authorName: 'Ann', messageCount: 2, fileCount: 1, previewText: 'one\ntwo' }, '{}');
    assert.strictEqual(form.callback_id, YOUTRACK_MODAL_CALLBACK);
    assert.strictEqual(form.blocks[0].text?.text, '*From:* Ann (2 messages) + 1 file\n\n>one\n>two');
    /** @type {Record<string, any>} */
    const values = {};
    const answers = ['The title', 'Bug', 'Major', 'More'];
    for (const [i, block] of form.blocks.filter((b) => b.type === 'input').entries()) {
      const { action_id, type } = /** @type {any} */ (block).element;
      const answer = answers[i];
      values[/** @type {any} */ (block).block_id] = {
        [action_id]: type === 'static_select' ? { selected_option: { value: answer } } : { value: answer },
      };
    }
    assert.deepStrictEqual(readTicketForm(values), {
      summary: 'The title',
      type: 'Bug',
      priority: 'Major',
      extra: 'More',
    });
  });

  it('falls back on the defaults for fields left out', () => {
    assert.deepStrictEqual(readTicketForm({}), {
      summary: '',
      type: DEFAULT_TYPE,
      priority: DEFAULT_PRIORITY,
      extra: '',
    });
  });
});
