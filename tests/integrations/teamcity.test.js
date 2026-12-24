import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { listRecentBuildsTool } from '../../agent/tools/teamcity.js';
import {
  buildDurationMs,
  buildStatusEmoji,
  buildTypeLocator,
  buildUrl,
  listBuilds,
  locatorValue,
  parseTcDate,
  tcDate,
} from '../../integrations/teamcity.js';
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
    assert.strictEqual(buildStatusEmoji({ id: 1, status: 'SUCCESS' }), ':large_green_circle:');
    assert.strictEqual(buildStatusEmoji({ id: 1, status: 'FAILURE' }), ':red_circle:');
    assert.strictEqual(buildStatusEmoji({ id: 1, status: 'SUCCESS', state: 'running' }), ':hourglass_flowing_sand:');
  });
});

describe('TeamCity dates', () => {
  it('parses TeamCity timestamps with their offset', () => {
    assert.strictEqual(parseTcDate('20261029T094450+0100'), Date.parse('2026-10-29T08:44:50Z'));
  });

  it('returns 0 for missing or malformed values', () => {
    assert.strictEqual(parseTcDate(undefined), 0);
    assert.strictEqual(parseTcDate('yesterday'), 0);
  });

  it('writes a time in the format it reads', () => {
    const sec = Date.parse('2026-12-12T13:05:09Z') / 1000;
    assert.strictEqual(tcDate(sec), '20261212T130509+0000');
    assert.strictEqual(parseTcDate(tcDate(sec)), sec * 1000);
  });
});

describe('builds since a time', () => {
  const originalFetch = globalThis.fetch;
  let fetchMock;
  const build = (n, startDate) => ({
    id: n,
    number: String(n),
    status: 'FAILURE',
    statusText: 'Tests failed',
    buildType: { id: 'Main_E2e', name: 'E2E' },
    startDate,
  });

  beforeEach(() => {
    process.env.TEAMCITY_TOKEN = 'test-token';
    fetchMock = mock.fn(async () => ({
      ok: true,
      json: async () => ({ build: [build(2, '20261212T120000+0000'), build(1, '20261211T235900+0000')] }),
    }));
    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('asks TeamCity for builds started since then, the + encoded', async () => {
    await listBuilds({ count: 100, status: 'FAILURE', sinceSec: Date.parse('2026-12-11T13:00:00Z') / 1000 });
    const url = fetchMock.mock.calls[0].arguments[0];
    assert.ok(url.includes('locator=count:100,status:FAILURE,sinceDate:20261211T130000%2B0000&'), url);
  });

  it('links each build, shows when it started, and says when the page is full', async () => {
    // Tests run in UTC (the fixture's time zone)
    const result = await listRecentBuildsTool.handler({ count: 2, since: '2026-12-11 13:00' }, {});
    const text = result.content[0].text;
    // A real link, or the agent makes one up
    assert.ok(text.includes(`**[#2](${buildUrl('Main_E2e', 2)})** (id:2) Sat 12 Dec 12:00 — E2E`), text);
    assert.match(text, /Only the newest 2; there may be more/);
    assert.ok(fetchMock.mock.calls[0].arguments[0].includes('sinceDate:20261211T130000%2B0000'));
  });

  it('lists a build that is still running as such, but none when asked for a result or for rates', async () => {
    const running = {
      ...build(3, '20261212T130000+0000'),
      state: 'running',
      status: 'SUCCESS',
      statusText: 'Tests passed: 9',
    };
    fetchMock.mock.mockImplementation(async () => ({ ok: true, json: async () => ({ build: [running] }) }));
    const result = await listRecentBuildsTool.handler({}, {});
    const text = result.content[0].text;
    assert.match(text, /^:hourglass_flowing_sand: .* still running, so far: Tests passed: 9/);
    await listRecentBuildsTool.handler({ status: 'SUCCESS' }, {});
    await listBuilds({ count: 5 });
    const asked = fetchMock.mock.calls.map((c) => c.arguments[0].includes('running:any'));
    assert.deepStrictEqual(asked, [true, false, false]);
  });

  it('refuses a since that is not a time, without asking TeamCity', async () => {
    const result = await listRecentBuildsTool.handler({ since: 'yesterday' }, {});
    assert.strictEqual(result.isError, true);
    assert.strictEqual(fetchMock.mock.callCount(), 0);
  });
});
