import assert from 'node:assert';
import { describe, it } from 'node:test';

import { clip, errorText, formatBytes, formatDuration, maskSecrets, percent, toolError } from '../../utils/helpers.js';

describe('errorText', () => {
  it('prefers a Slack API error code, then the message, then the value as text', () => {
    const slack = Object.assign(new Error('An API error occurred: channel_not_found'), {
      data: { error: 'channel_not_found' },
    });
    assert.strictEqual(errorText(slack), 'channel_not_found');
    assert.strictEqual(errorText(new Error('TeamCity API error (HTTP 500)')), 'TeamCity API error (HTTP 500)');
    assert.strictEqual(errorText('plain'), 'plain');
    assert.strictEqual(errorText(null), 'null');
  });

  it('builds tool error results', () => {
    assert.deepStrictEqual(toolError('TeamCity error', new Error('down')), {
      content: [{ type: 'text', text: 'TeamCity error: down' }],
      isError: true,
    });
  });
});

describe('text helpers', () => {
  it('clips at a word boundary and marks the cut', () => {
    assert.strictEqual(clip('short', 10), 'short');
    assert.strictEqual(clip('the quick brown fox jumps', 16), 'the quick brown…');
  });

  it('masks secrets in key=value pairs, bearer tokens and URLs', () => {
    assert.strictEqual(
      maskSecrets('password=hunter2 Authorization: Bearer abc.def https://bob:pw@db.example/x'),
      'password=[redacted] Authorization: [redacted] https://bob:[redacted]@db.example/x',
    );
  });
});

describe('number helpers', () => {
  it('formats shares, sizes and durations', () => {
    assert.strictEqual(percent(0.256), '26%');
    assert.deepStrictEqual(
      [formatBytes(380 * 1024), formatBytes(24 * 1024 ** 2), formatBytes(2.2 * 1024 ** 3)],
      ['380 KB', '24.0 MB', '2.20 GB'],
    );
    assert.deepStrictEqual(
      [formatDuration(45), formatDuration(600), formatDuration(9000)],
      ['45 s', '10 min', '2.5 h'],
    );
  });
});
