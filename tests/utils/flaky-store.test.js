import assert from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { getRecentFailures, importFlakyLogs, recordBuildResults, searchTests } from '../../utils/flaky-store.js';

// Tests run on an in-memory database of their own (the fixture's `database`); each uses a config of its own.
const keepName = (/** @type {string} */ n) => n;
const fail = (/** @type {string} */ name) => ({ name, status: /** @type {const} */ ('FAILURE') });

describe('failure log pruning', () => {
  it('drops tests that no longer appear in any kept build', () => {
    const config = 'Test_Pruning';
    recordBuildResults(config, 1, '1', [fail('renamed-away')], keepName);
    for (let b = 2; b <= 301; b++) recordBuildResults(config, b, String(b), [fail('still-failing')], keepName);
    const names = getRecentFailures(config, 30).map((t) => t.name);
    assert.deepStrictEqual(names, ['still-failing']);
  });

  it("keeps each test's newest 60 runs, and records a build once", () => {
    const config = 'Test_Runs';
    for (let b = 1; b <= 70; b++) recordBuildResults(config, b, String(b), [fail('often')], keepName);
    recordBuildResults(config, 70, '70', [fail('often'), fail('late')], keepName);
    assert.deepStrictEqual(
      getRecentFailures(config, 30).map((t) => [t.name, t.failures]),
      [['often', 60]],
    );
  });
});

describe('infra kills stay out of the failure log', () => {
  it('skips OOM-killed workers (real incident strings), keeps real failures', () => {
    const config = 'Test_InfraKills';
    recordBuildResults(
      config,
      1,
      '1',
      [
        { name: 'order: creates an order', status: 'FAILURE' },
        { name: 'e2e: packages/api/e2e/order.e2e-spec.ts: Jest failed to execute suite', status: 'FAILURE' },
        {
          name: 'invoice: posts an invoice',
          status: 'FAILURE',
          details:
            'Jest worker was terminated by another process: signal=SIGKILL, exitCode=null. ' +
            'Operating system logs may contain more information on why this occurred.',
        },
      ],
      keepName,
    );
    const names = getRecentFailures(config, 30).map((t) => t.name);
    assert.deepStrictEqual(names, ['order: creates an order']);
  });
});

describe('configs with no log yet', () => {
  it('reads as empty, and a later build is still recorded', () => {
    const config = 'Test_Unknown';
    assert.deepStrictEqual(getRecentFailures(config, 30), []);
    recordBuildResults(config, 1, '1', [fail('first-failure')], keepName);
    assert.deepStrictEqual(
      getRecentFailures(config, 30).map((t) => t.name),
      ['first-failure'],
    );
  });
});

describe('searchTests', () => {
  it('matches part of the name or short name in any case, most failures first', () => {
    const config = 'Test_Search';
    recordBuildResults(config, 1, '1', [fail('Rechnung: Größe prüfen'), fail('Order: total')], (n) => n.split(': ')[1]);
    recordBuildResults(config, 2, '2', [fail('Order: total')], (n) => n.split(': ')[1]);
    assert.deepStrictEqual(
      searchTests(config, 'GRÖSSE').map((t) => t.name),
      [],
      'case folding, not spelling',
    );
    assert.deepStrictEqual(
      searchTests(config, 'größe').map((t) => t.name),
      ['Rechnung: Größe prüfen'],
    );
    assert.deepStrictEqual(
      searchTests(config, 'R').map((t) => [t.name, t.failures]),
      [
        ['Order: total', 2],
        ['Rechnung: Größe prüfen', 1],
      ],
    );
  });
});

describe('importFlakyLogs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fenix-flaky-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('imports each old JSON log once and keeps the file as a backup', () => {
    const now = Date.now();
    const log = {
      configId: 'Test_Import',
      builds: { 7: { ts: now - 1000, failedTests: ['t1'] }, 8: { ts: now, failedTests: ['t1'] } },
      tests: {
        t1: {
          name: 'cart: adds an item',
          shortName: 'adds an item',
          runs: [
            { buildId: 7, status: 'FAILURE', ts: now - 1000, buildNumber: '7' },
            { buildId: 8, status: 'FAILURE', ts: now, buildNumber: '8' },
          ],
          lastSeen: now,
          lastFailed: now,
        },
      },
    };
    writeFileSync(join(dir, 'Test_Import.json'), JSON.stringify(log));
    assert.strictEqual(importFlakyLogs(dir), 2);
    assert.deepStrictEqual(getRecentFailures('Test_Import', 1), [
      { name: 'cart: adds an item', shortName: 'adds an item', failures: 2, lastFailed: now },
    ]);
    assert.ok(existsSync(join(dir, 'Test_Import.json.imported')));

    // A crash between the import and the rename leaves the file; the config is not imported twice
    writeFileSync(join(dir, 'Test_Import.json'), JSON.stringify(log));
    assert.strictEqual(importFlakyLogs(dir), 0);
    assert.strictEqual(getRecentFailures('Test_Import', 1)[0].failures, 2);

    // A build already in the log is not recorded again
    recordBuildResults('Test_Import', 8, '8', [{ name: 'cart: adds an item', status: 'FAILURE' }], keepName);
    assert.strictEqual(getRecentFailures('Test_Import', 1)[0].failures, 2);
  });
});
