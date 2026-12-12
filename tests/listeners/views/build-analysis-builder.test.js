import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { formatAnalysis } from '../../../listeners/views/build-analysis-builder.js';

describe('formatAnalysis author ranking', () => {
  const commit = (sha, user, comment, files) => ({
    version: sha.padEnd(40, '0'),
    username: user,
    user: { name: user },
    comment,
    files: { file: files.map((f) => ({ file: f })) },
  });

  const analysis = (changes) => ({
    details: { id: 7, number: '7', buildType: { id: 'Main_E2e', name: 'Main E2E' }, statistics: { property: [] } },
    failures: { testOccurrence: [{ name: 'invoices: creates an invoice', newFailure: true, duration: 1000 }] },
    changes: { change: changes },
    flakyMap: new Map(),
    historicalFileFreq: new Map(),
    buildLogErrors: [],
    errorOrigin: null,
    originChanges: null,
  });

  it('ranks authors by score and lists their strongest commits first', () => {
    const text = formatAnalysis(
      analysis([
        commit('bbbbbbb', 'bob.example', 'Tweak README wording', ['README.md']),
        commit('aaaaaaa', 'alice.example', 'Invoice validation', ['packages/api/src/invoice/invoice.service.ts']),
      ]),
    );
    const lines = text.split('\n');
    const alice = lines.findIndex((l) => l.includes('*alice.example*'));
    const bob = lines.findIndex((l) => l.includes('*bob.example*'));
    assert.ok(alice !== -1 && bob !== -1, text);
    assert.ok(alice < bob, 'author whose files match the failing test ranks first');
    assert.match(lines[alice], /:first_place_medal:/);
    assert.match(lines[alice + 1], /`aaaaaaa0` Invoice validation/);
  });

  it('shows commit titles and test names literally, so they cannot notify a channel or plant a link', () => {
    const changes = [
      commit('aaaaaaa', 'alice.example', 'Fix <!channel> <https://x.example|docs>', ['packages/api/src/invoice/a.ts']),
    ];
    const data = analysis(changes);
    data.failures.testOccurrence[0].name = 'invoices: List<Invoice> & co';
    const text = formatAnalysis(data);
    assert.ok(!text.includes('<!channel>'), text);
    assert.match(text, /Fix &lt;!channel&gt; &lt;https:\/\/x\.example\|docs&gt;/);
    assert.match(text, /List&lt;Invoice&gt; &amp; co/);
  });
});

// Fixtures modelled on a real incident: the kernel OOM killer SIGKILLed Jest
// workers on the agents for ~15 builds in a row. TeamCity reported each dead
// suite as a failed test occurrence, and the bot blamed the builds' commit
// authors. Names and commits are synthetic; the Jest strings are the real ones.
describe('formatAnalysis infra kills', () => {
  const JEST_SUITE_KILL = 'e2e: packages/api/e2e/order.e2e-spec.ts: Jest failed to execute suite';
  const SIGKILL_DETAILS =
    'Jest worker was terminated by another process: signal=SIGKILL, exitCode=null. ' +
    'Operating system logs may contain more information on why this occurred.';

  const commit = (sha, user, comment, files) => ({
    version: sha.padEnd(40, '0'),
    username: user,
    user: { name: user },
    comment,
    files: { file: files.map((f) => ({ file: f })) },
  });

  const analysis = (testOccurrence, changes) => ({
    details: {
      id: 9,
      number: '9',
      status: 'FAILURE',
      statusText: 'Tests failed: 15 (15 new)',
      buildType: { id: 'Main_E2e', name: 'Main E2E' },
      agent: { name: 'ci-agent-2' },
      statistics: { property: [] },
    },
    failures: { testOccurrence },
    changes: { change: changes },
    flakyMap: new Map(),
    historicalFileFreq: new Map(),
    buildLogErrors: [],
    errorOrigin: null,
    originChanges: null,
  });

  it('reports the kill as infra and does not rank commit authors', () => {
    const text = formatAnalysis(
      analysis(
        [
          { name: JEST_SUITE_KILL, newFailure: true },
          { name: 'ProductResolver (e2e): updates stock', newFailure: true, details: SIGKILL_DETAILS },
        ],
        [commit('aaaaaaa', 'alice.example', 'Order rework', ['packages/api/src/order/order.service.ts'])],
      ),
    );
    assert.match(text, /Infra: worker SIGKILLed \(2\)/);
    assert.match(text, /Check agent memory/);
    assert.match(text, /`journalctl -k` on ci-agent-2/);
    assert.ok(text.includes('packages/api/e2e/order.e2e-spec.ts'), text);
    assert.ok(!text.includes('Likely cause'), text);
    assert.ok(!text.includes('alice.example'), text);
    assert.ok(!text.includes('New failures'), text);
    assert.ok(!text.includes(':rotating_light:'), 'must not fall into build-error analysis');
  });

  it('still ranks commits for real new failures seen next to an infra kill', () => {
    const text = formatAnalysis(
      analysis(
        [
          { name: 'invoices: creates an invoice', newFailure: true, duration: 1000 },
          { name: JEST_SUITE_KILL, newFailure: true },
        ],
        [commit('aaaaaaa', 'alice.example', 'Invoice validation', ['packages/api/src/invoice/invoice.service.ts'])],
      ),
    );
    assert.match(text, /New failures \(1\)/);
    assert.match(text, /Likely cause/);
    assert.match(text, /alice\.example/);
    assert.match(text, /Infra: worker SIGKILLed \(1\)/);
  });
});

describe('formatAnalysis build-level infra failure', () => {
  const commit = (sha, user, comment, files) => ({
    version: sha.padEnd(40, '0'),
    username: user,
    user: { name: user },
    comment,
    files: { file: files.map((f) => ({ file: f })) },
  });

  const base = {
    details: {
      id: 46476,
      number: '3326',
      buildType: { id: 'Master_PhxE2eFrontEnd', name: 'PHX E2E FrontEnd' },
      statusText: 'Tests passed: 361; exit code 1 (Step: Infra Up (Command Line))',
      agent: { name: 'external-agent-3' },
      statistics: { property: [] },
    },
    failures: { testOccurrence: [] },
    changes: {
      change: [
        commit('aaaaaaa', 'alice.example', 'Invoice validation', ['packages/api/src/invoice/invoice.service.ts']),
      ],
    },
    flakyMap: new Map(),
    historicalFileFreq: new Map(),
    buildLogErrors: [],
    errorOrigin: null,
    originChanges: null,
  };

  it('reports OOM builds as infra with no author ranking', () => {
    const text = formatAnalysis({ ...base, infraFailure: { kind: 'oom-build' } });
    assert.match(text, /Infra failure: OOM during the Docker image build/);
    assert.match(text, /not suspects/);
    assert.match(text, /not analyzed for blame/);
    assert.ok(!text.includes('Likely cause'), text);
    assert.ok(!text.includes('alice.example'), 'no author named on an infra failure');
  });

  it('reports dead infra steps as infra with no author ranking', () => {
    const text = formatAnalysis({ ...base, infraFailure: { kind: 'infra-step' } });
    assert.match(text, /Infra failure: a pre-test step failed/);
    assert.ok(!text.includes('Likely cause'), text);
  });
});
