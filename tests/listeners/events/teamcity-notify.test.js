import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

/** @type {any} */
let analysis;
const analyzeBuild = mock.fn(async () => {
  if (analysis instanceof Error) throw analysis;
  return analysis;
});
mock.module('../../../integrations/build-analysis.js', { namedExports: { analyzeBuild } });
const { handleTeamCityNotify } = await import('../../../listeners/events/teamcity-notify.js');
const { buildUrl } = await import('../../../integrations/teamcity.js');
const { getRecentFailures } = await import('../../../utils/flaky-store.js');
const { readRange } = await import('../../../utils/usage-store.js');

const BUILD = 4711;
const LINK = `<${buildUrl('Main_E2e', BUILD)}|Main / E2E #88>`;

/** @type {any[]} */
let posted;
const notify = (/** @type {any} */ event) =>
  handleTeamCityNotify(
    /** @type {any} */ ({
      client: { chat: { postMessage: async (/** @type {any} */ m) => posted.push(m) } },
      event: { bot_id: 'B0TEAMCITY', channel: 'C1', ts: '5.0', text: `${LINK} *failed*`, ...event },
      logger: { error() {} },
    }),
  );
const analyses = () => readRange(new Date(0), new Date(Date.now() + 1000)).filter((r) => r.kind === 'teamcity');

beforeEach(() => {
  posted = [];
  analyzeBuild.mock.resetCalls();
  analysis = {
    details: {
      id: BUILD,
      number: '88',
      status: 'FAILURE',
      statusText: 'Tests failed: 1',
      buildType: { id: 'Main_E2e' },
    },
    failures: { testOccurrence: [{ name: 'Checkout: pays by card', newFailure: true, details: 'expected 200' }] },
    changes: { change: [] },
    flakyMap: new Map(),
    historicalFileFreq: new Map(),
    buildLogErrors: [],
    errorOrigin: null,
    originChanges: null,
    infraFailure: null,
  };
});

describe('handleTeamCityNotify', () => {
  it("answers in the notification's thread, and logs the failed test and a run without tokens", async () => {
    await notify({});
    assert.deepStrictEqual(analyzeBuild.mock.calls[0].arguments, [BUILD, 'Main_E2e']);
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].channel, 'C1');
    assert.strictEqual(posted[0].thread_ts, '5.0');
    assert.match(posted[0].text, /pays by card/);
    assert.strictEqual(getRecentFailures('Main_E2e', 1).length, 1);
    assert.strictEqual(analyses().length, 1);
  });

  it("leaves everything else alone: other bots, people, passed builds, messages without a build's link", async () => {
    await notify({ bot_id: 'B0OTHER' });
    await notify({ bot_id: undefined, user: 'U0OWNER' });
    await notify({ text: `${LINK} is successful` });
    await notify({ text: 'The agent *failed* to start' });
    assert.strictEqual(analyzeBuild.mock.callCount(), 0);
    assert.strictEqual(posted.length, 0);
  });

  it('says in the thread when the build cannot be analysed', async () => {
    analysis = new Error('TeamCity API error (HTTP 503)');
    await notify({});
    assert.strictEqual(posted.length, 1);
    assert.strictEqual(posted[0].thread_ts, '5.0');
    assert.match(posted[0].text, /Could not analyze build 4711: TeamCity API error \(HTTP 503\)/);
  });
});
