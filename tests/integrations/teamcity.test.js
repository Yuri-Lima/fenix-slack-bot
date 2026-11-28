import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { buildDurationMs, buildStatusEmoji, buildTypeLocator, locatorValue } from '../../integrations/teamcity.js';
import { getTestHistory } from '../../integrations/test-history.js';

// Real-world shape: commas and colons are locator syntax, and TeamCity
// answered HTTP 400 when they were only URL-encoded.
const NAME = 'Layout overlay hide, remove, and add palette: removes a field — restores it → ok (+1)';

describe('locatorValue', () => {
  it('round-trips the value through base64url', () => {
    const encoded = locatorValue(NAME);
    assert.ok(encoded.startsWith('$base64:'));
    assert.strictEqual(Buffer.from(encoded.slice('$base64:'.length), 'base64url').toString('utf-8'), NAME);
  });

  it('contains no locator or URL syntax characters', () => {
    assert.doesNotMatch(locatorValue(NAME).slice('$base64:'.length), /[,:()&=?/+ ]/);
  });
});

describe('getTestHistory', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock;

  beforeEach(() => {
    process.env.TEAMCITY_TOKEN = 'test-token';
    fetchMock = mock.fn(async () => ({
      ok: true,
      json: async () => ({ testOccurrence: [{ status: 'FAILURE' }, { status: 'SUCCESS' }, { status: 'SUCCESS' }] }),
    }));
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends the test name base64-encoded so TeamCity can parse the locator', async () => {
    const history = await getTestHistory(NAME, 'Unrecorded_Config', 3);
    const url = fetchMock.mock.calls[0].arguments[0];
    assert.ok(url.includes(`test:(name:${locatorValue(NAME)})`), url);
    assert.ok(!url.includes(encodeURIComponent(NAME)));
    const { runs, ...counts } = history;
    assert.deepStrictEqual(counts, { passes: 2, failures: 1, total: 3, rate: 1 / 3 });
    assert.strictEqual(runs.length, 3);
  });
});

describe('TeamCity read helpers', () => {
  it('builds a buildType locator only for plain config IDs', () => {
    assert.strictEqual(buildTypeLocator('Phx_Backend.Build-2'), 'buildType:(id:Phx_Backend.Build-2)');
    assert.throws(() => buildTypeLocator('x),status:(SUCCESS'), /Invalid build configuration ID/);
  });

  it('prefers the net duration and names statuses one way', () => {
    const stats = (/** @type {Array<[string, string]>} */ props) => ({
      id: 1,
      statistics: { property: props.map(([name, value]) => ({ name, value })) },
    });
    assert.strictEqual(
      buildDurationMs(
        stats([
          ['BuildDuration', '3900000'],
          ['BuildDurationNetTime', '3600000'],
        ]),
      ),
      3600000,
    );
    assert.strictEqual(buildDurationMs(stats([['BuildDuration', '60000']])), 60000);
    assert.strictEqual(buildDurationMs({ id: 1 }), null);
    assert.strictEqual(buildStatusEmoji('SUCCESS'), ':large_green_circle:');
    assert.strictEqual(buildStatusEmoji('FAILURE'), ':red_circle:');
  });
});
