import { readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { isInfraKill } from '../integrations/test-history.js';
import { db, transaction } from './db.js';
import { readJsonFile } from './json-file.js';
import { DAY_MS } from './time.js';

// Failure log per build configuration, in Fenix's database (utils/db.js). TeamCity only notifies Slack about
// failed builds, so this records which tests failed and when -- it is not a pass/fail history. Fail rates always
// come from TeamCity (integrations/test-history.js getTestHistory). Logs written before the database
// (data/flaky/<config>.json) are imported once at start.

/** Where the per-config JSON logs were kept before the database; read only to import them. */
const FLAKY_DIR = join(resolvePath(config.dataDir), 'flaky');
const MAX_RUNS_PER_TEST = 60;
const MAX_BUILDS = 300;

/** @typedef {{ name: string, shortName: string, failures: number, lastFailed: number }} TestFailures */
/**
 * A config's log as the JSON files before the database held it.
 * @typedef {{ configId?: string, builds?: Record<string, { ts: number }>, tests?: Record<string, { name: string,
 *   shortName: string, runs: Array<{ buildId: number, buildNumber?: string, status: string, ts: number }> }> }} OldLog
 */

/**
 * Record test results from a completed build, once per build. Infra kills (host OOM SIGKILLing a test worker, see
 * isInfraKill) are skipped: they say nothing about the test and would poison the flaky-rate stats. Each test keeps its
 * newest MAX_RUNS_PER_TEST runs; a config keeps its newest MAX_BUILDS builds, and tests that have no run in any of
 * them are dropped, so renamed or deleted tests do not accumulate forever.
 * @param {string} configId
 * @param {number} buildId
 * @param {string} buildNumber
 * @param {Array<{ name: string, status: 'FAILURE' | 'SUCCESS', details?: string }>} testResults
 * @param {(name: string) => string} shortNameFn
 */
export function recordBuildResults(configId, buildId, buildNumber, testResults, shortNameFn) {
  const ts = Date.now();
  transaction(db(), () => {
    const added = db()
      .prepare('INSERT INTO flaky_builds (config_id, build_id, ts) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
      .run(configId, buildId, ts);
    if (!added.changes) return;
    for (const { name, status, details } of testResults) {
      if (isInfraKill({ name, details })) continue;
      addRun(configId, name, shortNameFn(name), { buildId, buildNumber, status, ts });
    }
    trim(configId);
  });
}

/**
 * @param {string} configId
 * @param {string} name
 * @param {string} shortName
 * @param {{ buildId: number, buildNumber?: string, status: string, ts: number }} run
 */
function addRun(configId, name, shortName, { buildId, buildNumber, status, ts }) {
  db()
    .prepare('INSERT INTO flaky_tests (config_id, name, short_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
    .run(configId, name, shortName);
  db()
    .prepare(
      `INSERT INTO flaky_runs (config_id, name, build_id, build_number, status, ts) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(configId, name, buildId, buildNumber ?? null, status, ts);
}

/**
 * Keep each test's newest runs and the config's newest builds, then drop the tests no kept build has.
 * @param {string} configId
 */
function trim(configId) {
  db()
    .prepare(
      `DELETE FROM flaky_runs WHERE rowid IN (
         SELECT rowid FROM (
           SELECT rowid, row_number() OVER (PARTITION BY name ORDER BY ts DESC, build_id DESC) AS n
           FROM flaky_runs WHERE config_id = ?)
         WHERE n > ?)`,
    )
    .run(configId, MAX_RUNS_PER_TEST);
  const pruned = db()
    .prepare(
      `DELETE FROM flaky_builds WHERE config_id = ? AND build_id IN (
         SELECT build_id FROM flaky_builds WHERE config_id = ? ORDER BY ts DESC, build_id DESC LIMIT -1 OFFSET ?)`,
    )
    .run(configId, configId, MAX_BUILDS);
  if (!pruned.changes) return;
  db()
    .prepare(
      `DELETE FROM flaky_tests WHERE config_id = ? AND NOT EXISTS (
         SELECT 1 FROM flaky_runs r JOIN flaky_builds b ON b.config_id = r.config_id AND b.build_id = r.build_id
         WHERE r.config_id = flaky_tests.config_id AND r.name = flaky_tests.name)`,
    )
    .run(configId);
  db()
    .prepare(
      `DELETE FROM flaky_runs WHERE config_id = ?
       AND NOT EXISTS (SELECT 1 FROM flaky_tests t WHERE t.config_id = flaky_runs.config_id AND t.name = flaky_runs.name)`,
    )
    .run(configId);
}

/**
 * Each logged test of a config with its failures since `cutoff` (epoch ms) and its last failure, most failures first.
 * @param {string} configId
 * @param {number} cutoff
 * @returns {TestFailures[]}
 */
function failuresSince(configId, cutoff) {
  return /** @type {TestFailures[]} */ (
    db()
      .prepare(
        `SELECT t.name, t.short_name AS shortName,
           count(CASE WHEN r.status = 'FAILURE' AND r.ts >= ? THEN 1 END) AS failures,
           coalesce(max(CASE WHEN r.status = 'FAILURE' THEN r.ts END), 0) AS lastFailed
         FROM flaky_tests t JOIN flaky_runs r ON r.config_id = t.config_id AND r.name = t.name
         WHERE t.config_id = ?
         GROUP BY t.name ORDER BY failures DESC, lastFailed DESC`,
      )
      .all(cutoff, configId)
  ).map((row) => ({ ...row })); // plain objects, not SQLite's null-prototype rows
}

/**
 * Tests with logged failures in the last `days`, most failures first.
 * @param {string} configId
 * @param {number} days
 * @returns {TestFailures[]}
 */
export function getRecentFailures(configId, days) {
  return failuresSince(configId, Date.now() - days * DAY_MS).filter((t) => t.failures > 0);
}

/**
 * Search logged tests by partial name match (case-insensitive, any language), at most 20, most failures first.
 * @param {string} configId
 * @param {string} query
 * @returns {TestFailures[]}
 */
export function searchTests(configId, query) {
  const q = query.toLowerCase();
  return failuresSince(configId, 0)
    .filter((t) => t.name.toLowerCase().includes(q) || t.shortName.toLowerCase().includes(q))
    .slice(0, 20);
}

/**
 * Import the per-config JSON logs written before the database, once: each config in one transaction, its file then
 * kept as `<config>.json.imported`.
 * @param {string} [dir]
 * @returns {number} runs imported
 */
export function importFlakyLogs(dir = FLAKY_DIR) {
  let names;
  try {
    names = readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return 0;
  }
  let imported = 0;
  for (const file of names) {
    const path = join(dir, file);
    const data = /** @type {OldLog | null} */ (readJsonFile(path, null));
    const configId = data?.configId;
    if (!configId) continue;
    if (!db().prepare('SELECT 1 FROM flaky_imports WHERE config_id = ?').get(configId)) {
      transaction(db(), () => {
        for (const [buildId, build] of Object.entries(data.builds ?? {})) {
          db()
            .prepare('INSERT INTO flaky_builds (config_id, build_id, ts) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
            .run(configId, Number(buildId), build.ts);
        }
        for (const test of Object.values(data.tests ?? {})) {
          for (const run of test.runs) {
            addRun(configId, test.name, test.shortName, run);
            imported++;
          }
        }
        db().prepare('INSERT INTO flaky_imports (config_id) VALUES (?)').run(configId);
      });
    }
    renameSync(path, `${path}.imported`);
  }
  return imported;
}
