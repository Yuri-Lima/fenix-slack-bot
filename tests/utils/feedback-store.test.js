import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { addFeedback, listFeedback } from '../../utils/feedback-store.js';

const entry = (userId) => ({
  userId,
  userName: userId,
  originalText: '(thumbs up button)',
  summary: 'Positive quick feedback on bot response',
  category: /** @type {const} */ ('praise'),
  sentiment: /** @type {const} */ ('positive'),
  actionable: 'Keep doing what worked in this response',
  source: /** @type {const} */ ('button'),
});

describe('addFeedback', () => {
  it('gives entries saved in the same millisecond different IDs', () => {
    const now = mock.method(Date, 'now', () => 1_800_000_000_000);
    try {
      const userId = `U0FB${process.hrtime.bigint().toString(36)}`;
      const first = addFeedback(entry(userId));
      const second = addFeedback(entry(userId));
      assert.notStrictEqual(first.id, second.id);
      assert.ok(first.id.startsWith('fb_'));
      const saved = listFeedback({ userId }).map((e) => e.id);
      assert.deepStrictEqual(saved, [second.id, first.id]);
    } finally {
      now.mock.restore();
    }
  });
});
