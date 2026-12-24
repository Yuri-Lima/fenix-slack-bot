import assert from 'node:assert';
import { describe, it } from 'node:test';
import { checkChoices, config } from '../config.js';

describe('checkChoices', () => {
  it('takes the values Fenix knows', () => {
    for (const mode of ['off', 'listen', 'owner', 'on']) {
      const changed = { ...config, gitlab: { ...config.gitlab, notify: { mode, channel: null } } };
      assert.strictEqual(checkChoices(/** @type {any} */ (changed)), changed);
    }
  });

  it('refuses a mistyped mode by name, so it cannot send what nobody turned on', () => {
    const gitlab = { ...config.gitlab, notify: { mode: 'Listen', channel: 'C1' } };
    assert.throws(
      () => checkChoices(/** @type {any} */ ({ ...config, gitlab })),
      /gitlab\.notify\.mode is "Listen"; it must be one of off, listen, owner, on/,
    );
    const grafana = { ...config.grafana, replyMode: undefined };
    assert.throws(() => checkChoices(/** @type {any} */ ({ ...config, grafana })), /grafana\.replyMode is undefined/);
  });
});
