import assert from 'node:assert';
import { describe, it } from 'node:test';
import { commandText, withoutOwnMention } from '../../../listeners/events/command-text.js';

describe('withoutOwnMention / commandText', () => {
  it("takes out Fenix's own mention and keeps everyone else's", () => {
    assert.strictEqual(withoutOwnMention('<@U0BOT> assign it to <@U0DANA>', 'U0BOT'), 'assign it to <@U0DANA>');
    assert.strictEqual(withoutOwnMention(' hi ', undefined), 'hi');
  });

  it('drops one closing "." or "!" from a command', () => {
    assert.strictEqual(commandText('<@U0BOT> limit <@U0DANA> 5/day!', 'U0BOT'), 'limit <@U0DANA> 5/day');
    assert.strictEqual(commandText('report.', 'U0BOT'), 'report');
  });
});
