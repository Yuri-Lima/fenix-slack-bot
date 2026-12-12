import { classifyBuildInfraFailure, errorFingerprint, extractBuildLogErrors } from './build-blame.js';
import { buildChanges, changedFiles, getBuild, hasFiles, listBuilds, tcFetchText } from './teamcity.js';
import { classifyTest, failedTests, getTestHistory, testRuns } from './test-history.js';

// Everything Fenix fetches from TeamCity to explain a failed build (integrations/build-blame.js decides what it
// means; listeners/views/build-analysis-builder.js writes it up): the build, its failed tests and their flaky
// history, its changes, past builds where the same tests failed and the files changed in them, and the build
// where the current error first appeared.

/** @typedef {import('./test-history.js').TcTestOccurrence} TestOccurrence */

// ── Historical correlation ──────────────────────────────────────────────

/**
 * Changed files per finished build, as the load that gives them: a build's changes never change, so entries never go
 * stale, and builds shared by several tests (looked up at the same time) are fetched once. Failed loads are not kept.
 * @type {Map<number, Promise<string[]>>}
 */
const buildFilesCache = new Map();
const BUILD_FILES_CACHE_MAX = 500;

/**
 * Files changed in a build, cached across analyses; none when they cannot be read.
 * @param {number} buildId
 * @returns {Promise<string[]>}
 */
function filesChangedInBuild(buildId) {
  const cached = buildFilesCache.get(buildId);
  if (cached) return cached;
  const load = buildChanges(buildId)
    .then((changes) => changes.flatMap(changedFiles))
    .catch(() => {
      buildFilesCache.delete(buildId);
      return /** @type {string[]} */ ([]);
    });
  buildFilesCache.set(buildId, load);
  if (buildFilesCache.size > BUILD_FILES_CACHE_MAX) {
    buildFilesCache.delete(/** @type {number} */ (buildFilesCache.keys().next().value));
  }
  return load;
}

/**
 * For new failing tests, find past builds where they also failed and count
 * how often each file changed in those builds: lowercased filePath -> count.
 * Lookups run in parallel (the TeamCity client caps concurrency).
 * @param {TestOccurrence[]} newFailures
 * @param {string} configId
 * @param {number} currentBuildId
 * @returns {Promise<Map<string, number>>}
 */
async function getHistoricalCorrelation(newFailures, configId, currentBuildId) {
  const names = newFailures
    .slice(0, 5)
    .map((t) => t.name || '')
    .filter(Boolean);

  /** @type {number[][]} */
  const pastBuildLists = await Promise.all(
    names.map(async (name) => {
      try {
        const runs = await testRuns(name, configId, { count: 8, failedOnly: true });
        const ids = /** @type {number[]} */ (
          runs.map((o) => o.build?.id).filter((id) => id !== undefined && id !== currentBuildId)
        );
        return [...new Set(ids)].slice(0, 5);
      } catch {
        return [];
      }
    }),
  );

  // Each (test, past build) pair counts once; builds shared by several tests are fetched once (see buildFilesCache)
  const filesPerPair = await Promise.all(pastBuildLists.flat().map((bid) => filesChangedInBuild(bid)));
  const fileFreq = new Map();
  for (const files of filesPerPair) {
    for (const filePath of files) {
      const lower = filePath.toLowerCase();
      fileFreq.set(lower, (fileFreq.get(lower) || 0) + 1);
    }
  }
  return fileFreq;
}

// ── Error-origin walk ───────────────────────────────────────────────────

/**
 * Walk recent builds (ALL statuses, newest first) backwards from the current
 * one to find where this exact error first appeared. The walk follows the
 * consecutive run of failures whose real-error fingerprint matches, and stops
 * at the first green build or at a failure with a different error. The build
 * whose commits deserve the blame is the ORIGIN of that streak — not the
 * build right before the current one.
 *
 * boundary: 'green' = streak starts right after a green build (clean origin),
 * 'other-error' = an unrelated failure sits behind the streak,
 * 'horizon' = streak extends past the fetched window.
 *
 * @returns {Promise<{buildId: number, buildNumber: string, priorFailures: number, lastGreenNumber: string | null, boundary: 'green' | 'other-error' | 'horizon'} | null>}
 */
async function findErrorOrigin(
  /** @type {string} */ configId,
  /** @type {number} */ currentBuildId,
  /** @type {string | null} */ currentFingerprint,
) {
  if (!currentFingerprint) return null;

  /** @type {import('./teamcity.js').TcBuild[]} */
  let builds;
  try {
    builds = await listBuilds({ configId, count: 20 });
  } catch {
    return null;
  }

  const idx = builds.findIndex((b) => b.id === currentBuildId);
  const earlier = idx >= 0 ? builds.slice(idx + 1) : builds.filter((b) => b.id !== currentBuildId);

  /** @type {import('./teamcity.js').TcBuild | null} */
  let origin = null;
  let matchCount = 0;
  /** @type {string | null} */
  let lastGreenNumber = null;
  /** @type {'green' | 'other-error' | 'horizon'} */
  let boundary = 'horizon';

  for (const b of earlier) {
    if (b.status === 'SUCCESS') {
      if (origin) {
        boundary = 'green';
        lastGreenNumber = b.number ?? null;
      }
      break;
    }
    if (errorFingerprint(b.statusText || '') === currentFingerprint) {
      origin = b;
      matchCount++;
    } else {
      if (origin) boundary = 'other-error';
      break;
    }
  }

  if (!origin) return null;
  return { buildId: origin.id, buildNumber: origin.number ?? '', priorFailures: matchCount, lastGreenNumber, boundary };
}

// ── Build analysis ──────────────────────────────────────────────────────

/**
 * Everything formatAnalysis needs about a failed build.
 * @param {number} buildId
 * @param {string} configId
 */
export async function analyzeBuild(buildId, configId) {
  const [details, failed, changeList] = await Promise.all([
    getBuild(buildId),
    failedTests(buildId, { details: true }),
    buildChanges(buildId),
  ]);
  // Infra kills (host OOM) are no test failures: no flaky history, no commit correlation.
  const realTests = failed.tests;
  const tests = [...failed.tests, ...failed.infraKills];
  const failures = { testOccurrence: tests };
  const changes = { change: changeList };
  const toCheck = realTests.slice(0, 15);
  const flakyMap = new Map();

  const historyChecks = toCheck.map(async (t) => {
    const name = t.name || '';
    if (!name) return;
    const hist = await getTestHistory(name, configId, 10);
    const classification = classifyTest(hist.rate, hist.total);
    if (classification === 'flaky') {
      flakyMap.set(name, Math.round(hist.rate * 100));
    }
  });
  await Promise.all(historyChecks);

  const newFailures = realTests.filter((t) => t.newFailure && !flakyMap.has(t.name));

  let historicalFileFreq = new Map();
  if (newFailures.length > 0) {
    historicalFileFreq = await getHistoricalCorrelation(newFailures, configId, buildId);
  }

  /** @type {string[]} */
  let buildLogErrors = [];
  let errorOrigin = null;
  let originChanges = null;

  let infraFailure = null;
  if (tests.length === 0) {
    buildLogErrors = await tcFetchText(`/downloadBuildLog.html?buildId=${buildId}&plain=true&lineCount=200`)
      .then(extractBuildLogErrors)
      // build log unavailable, statusText still carries the error
      .catch(() => []);
    infraFailure = classifyBuildInfraFailure(details.statusText || '', buildLogErrors);
    // An infra kill says nothing about the commits: skip the origin walk and the blame scoring.
    if (!infraFailure) {
      errorOrigin = await findErrorOrigin(configId, buildId, errorFingerprint(details.statusText || ''));
    }

    if (errorOrigin) {
      try {
        originChanges = (await buildChanges(errorOrigin.buildId)).filter(hasFiles);
        if (originChanges.length === 0) originChanges = null;
      } catch {
        originChanges = null;
      }
    }
  }

  return {
    details,
    failures,
    changes,
    flakyMap,
    historicalFileFreq,
    buildLogErrors,
    errorOrigin,
    originChanges,
    infraFailure,
  };
}
