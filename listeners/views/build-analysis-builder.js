import { config } from '../../config.js';
import { extractRealError, scoreCommitRelevance, scoreCommitsForError } from '../../integrations/build-blame.js';
import {
  buildDurationMs,
  buildUrl,
  changedFiles,
  commitAuthor,
  commitTitle,
  hasFiles,
  shortSha,
} from '../../integrations/teamcity.js';
import { INFRA_KILL_NAME_SUFFIX, isInfraKill } from '../../integrations/test-history.js';
import { andMore, clip, formatDuration, seconds, shortTestName } from '../../utils/helpers.js';
import { escapeSlack } from '../../utils/slack.js';

// The analysis of a failed TeamCity build as the Slack message Fenix posts under TeamCity's notification
// (data from integrations/build-analysis.js).

/** @typedef {import('../../integrations/test-history.js').TcTestOccurrence} TestOccurrence */

/** What to run on the agent after a memory kill: the builder's memory cap when config names the builder, and the kernel log. */
const OOM_CHECKS = [
  config.teamcity.buildkitBuilder &&
    `\`docker inspect ${config.teamcity.buildkitBuilder} --format "{{.HostConfig.Memory}}"\` (the builder's memory cap)`,
  '`journalctl -k | grep -iE "out of memory|oom"`',
]
  .filter(Boolean)
  .join(' and ');

// ── Formatting ──────────────────────────────────────────────────────────

const MEDALS = [':first_place_medal:', ':second_place_medal:', ':third_place_medal:'];
const COMMITS_PER_AUTHOR = 3;

/**
 * Rank commit authors by their commits' total score and list each author's
 * strongest commits with the evidence behind them. Shared by test-failure
 * and build-error analysis.
 * @param {string[]} lines - Output lines to append to
 * @param {Array<{ commit: import('../../integrations/teamcity.js').TcChange, score: number, evidence?: string[], matchedFiles?: string[] }>} scored
 * @returns {void}
 */
function pushAuthorRanking(lines, scored) {
  const byAuthor = new Map();
  for (const { commit, score, evidence = [], matchedFiles = [] } of scored) {
    const author = commitAuthor(commit);
    if (!byAuthor.has(author)) {
      byAuthor.set(author, { commits: [], totalScore: 0, totalFiles: 0, evidence: new Set(), matchedFiles: new Set() });
    }
    const entry = byAuthor.get(author);
    entry.commits.push({ commit, score });
    entry.totalScore += score;
    entry.totalFiles += changedFiles(commit).length;
    for (const e of evidence) entry.evidence.add(e);
    for (const f of matchedFiles) entry.matchedFiles.add(f);
  }

  const sorted = [...byAuthor.entries()].sort((a, b) => b[1].totalScore - a[1].totalScore);
  sorted.forEach(([author, data], i) => {
    const rank = MEDALS[i] || `#${i + 1}`;
    const n = data.commits.length;
    lines.push(`  ${rank} *${escapeSlack(author)}* (${n} commit${n > 1 ? 's' : ''}, ${data.totalFiles} files)`);
    const top = data.commits
      .sort((/** @type {any} */ a, /** @type {any} */ b) => b.score - a.score)
      .slice(0, COMMITS_PER_AUTHOR);
    for (const { commit } of top) {
      lines.push(`      \`${shortSha(commit)}\` ${escapeSlack(clip(commitTitle(commit), 100))}`);
    }
    const moreCommits = andMore(n, COMMITS_PER_AUTHOR, '      ');
    if (moreCommits) lines.push(moreCommits);
    const mf = [...data.matchedFiles].slice(0, 3);
    if (mf.length > 0) lines.push(`      :label: touches \`${mf.join('`, `')}\``);
    for (const e of [...data.evidence].slice(0, 2)) lines.push(`      ${e}`);
  });
}

/**
 * Display label for an infra-killed occurrence: the suite that was killed.
 * shortTestName() would collapse every kill to the identical fixed suffix.
 * @param {string | undefined} name
 * @returns {string}
 */
function infraKillLabel(name) {
  const full = (name || '').trim();
  if (full.endsWith(INFRA_KILL_NAME_SUFFIX)) {
    const suite = full.slice(0, -INFRA_KILL_NAME_SUFFIX.length).replace(/[\s:]+$/, '');
    if (suite) return shortTestName(suite);
  }
  return shortTestName(full);
}

/**
 * The build analysis as Slack mrkdwn.
 * @param {Awaited<ReturnType<typeof import('../../integrations/build-analysis.js').analyzeBuild>>} analysis
 * @returns {string}
 */
export function formatAnalysis({
  details,
  failures,
  changes,
  flakyMap,
  historicalFileFreq,
  buildLogErrors,
  errorOrigin,
  originChanges,
  infraFailure,
}) {
  const b = details;
  /** @type {TestOccurrence[]} */
  const occurrences = failures.testOccurrence || [];
  const infraKills = occurrences.filter(isInfraKill);
  const tests = occurrences.filter((t) => !isInfraKill(t));
  const commits = changes.change || [];

  const durationMin = formatDuration((buildDurationMs(b) ?? 0) / 1000);

  const newFailures = tests.filter((t) => t.newFailure);
  const preExisting = tests.filter((t) => !t.newFailure);

  const realNew = newFailures.filter((t) => !flakyMap.has(t.name));
  const flakyNew = newFailures.filter((t) => flakyMap.has(t.name));
  const flakyPre = preExisting.filter((t) => flakyMap.has(t.name));
  const brokenPre = preExisting.filter((t) => !flakyMap.has(t.name));
  const totalFlaky = flakyNew.length + flakyPre.length;

  const buildLink = buildUrl(b.buildType?.id, b.id);
  const configName = b.buildType?.name || b.buildType?.id;
  const agentName = b.agent?.name || '?';

  const lines = ['*Build Failure Analysis*'];
  lines.push(`\`${configName}\` | ${durationMin} | ${agentName} | <${buildLink}|View build>`);

  if (realNew.length > 0) {
    lines.push('');
    lines.push(`*:red_circle: New failures (${realNew.length}):*`);
    for (const t of realNew.slice(0, 10)) {
      const dur = t.duration ? ` (${seconds(t.duration)})` : '';
      lines.push(`  - \`${escapeSlack(shortTestName(t.name))}\`${dur}`);
    }
    const moreNew = andMore(realNew.length, 10);
    if (moreNew) lines.push(moreNew);

    // Likely cause with enriched scoring
    const realCommits = commits.filter(hasFiles);
    if (realCommits.length > 0) {
      const scored = realCommits.map((c) => ({ commit: c, ...scoreCommitRelevance(c, realNew, historicalFileFreq) }));
      lines.push('');
      lines.push('*:bust_in_silhouette: Likely cause:*');
      pushAuthorRanking(lines, scored);
    }
  }

  if (totalFlaky > 0) {
    const allFlaky = [...flakyNew, ...flakyPre];
    lines.push('');
    lines.push(`*:recycle: Flaky tests (${totalFlaky}):*`);
    for (const t of allFlaky.slice(0, 8)) {
      const pct = flakyMap.get(t.name) || '?';
      lines.push(`  - \`${escapeSlack(shortTestName(t.name))}\` (${pct}% fail rate)`);
    }
    const moreFlaky = andMore(allFlaky.length, 8);
    if (moreFlaky) lines.push(moreFlaky);
  }

  if (brokenPre.length > 0) {
    lines.push('');
    lines.push(`*:large_yellow_circle: Pre-existing (${brokenPre.length}):*`);
    for (const t of brokenPre.slice(0, 5)) {
      lines.push(`  - \`${escapeSlack(shortTestName(t.name))}\``);
    }
    const morePre = andMore(brokenPre.length, 5);
    if (morePre) lines.push(morePre);
  }

  if (infraKills.length > 0) {
    lines.push('');
    const n = infraKills.length;
    lines.push(`*:gear: Infra: worker SIGKILLed (${n}):*`);
    for (const t of infraKills.slice(0, 5)) {
      lines.push(`  - \`${escapeSlack(infraKillLabel(t.name))}\``);
    }
    const moreInfra = andMore(n, 5);
    if (moreInfra) lines.push(moreInfra);
    const where = agentName !== '?' ? `on ${agentName}` : 'on the agent';
    lines.push(
      `  _Killed by the host (likely OOM), not a test or commit problem. Check agent memory: \`journalctl -k\` ${where}._`,
    );
  }

  if (tests.length === 0 && infraKills.length === 0) {
    lines.push('');

    if (infraFailure) {
      if (infraFailure.kind === 'oom-build') {
        lines.push('*:bricks: Infra failure: OOM during the Docker image build.*');
        lines.push(
          '  _A memory limit killed the build (cgroup or host OOM) before any test ran. This is agent infrastructure, not a code or test problem; the commits in this build are not suspects._',
        );
        lines.push(`  _Check on the agent: ${OOM_CHECKS}._`);
      } else {
        lines.push('*:bricks: Infra failure: a pre-test step failed (Infra Up).*');
        lines.push(
          '  _No test ran. Treat it as infrastructure until the step log says otherwise; the commits in this build are not suspects._',
        );
      }
      const infraCommits = commits.filter(hasFiles);
      if (infraCommits.length > 0) {
        lines.push(
          `  _${infraCommits.length} commit${infraCommits.length > 1 ? 's' : ''} in this build, not analyzed for blame._`,
        );
      }
      return lines.join('\n');
    }

    const { core: coreError, hookContext } = extractRealError(b.statusText || '');

    if (coreError) {
      lines.push(`*:rotating_light: Build error:* ${escapeSlack(clip(coreError, 300))}`);
      if (hookContext) {
        const suite = hookContext.suite ? `, suite \`${escapeSlack(hookContext.suite)}\` was skipped` : '';
        lines.push(`  _failed in a \`${escapeSlack(hookContext.hook)}\` hook${suite}_`);
      }
    }

    const coreSnippet = coreError ? coreError.slice(0, 40) : null;
    const extraErrors = (buildLogErrors || []).filter((e) => !coreSnippet || !e.includes(coreSnippet));
    if (extraErrors.length > 0) {
      if (!coreError) lines.push('*:rotating_light: Build errors:*');
      for (const err of extraErrors.slice(0, coreError ? 2 : 5)) {
        lines.push(`  - ${escapeSlack(clip(err, 300))}`);
      }
    }

    if (!coreError && extraErrors.length === 0) {
      lines.push('_No test failures and no build problems reported._');
    }

    const currentCommits = commits.filter(hasFiles);
    const errorForScoring = coreError || (buildLogErrors || []).join(' ') || b.statusText || '';

    if (errorOrigin) {
      const originLink = buildUrl(b.buildType?.id, errorOrigin.buildId);
      const streak = errorOrigin.priorFailures + 1;
      const since =
        errorOrigin.boundary === 'green'
          ? `first failed in <${originLink}|#${errorOrigin.buildNumber}>${errorOrigin.lastGreenNumber ? ` (last green: #${errorOrigin.lastGreenNumber})` : ''}`
          : `failing since at least <${originLink}|#${errorOrigin.buildNumber}>`;
      lines.push('');
      lines.push(`*:large_yellow_circle: Not a new error:* ${since}, ${streak} builds in a row with this exact error.`);

      if (originChanges) {
        const scored = scoreCommitsForError(originChanges, errorForScoring);
        if (scored.length > 0) {
          lines.push('');
          lines.push(
            `*:bust_in_silhouette: Likely cause, commits in #${errorOrigin.buildNumber} (where the error first appeared):*`,
          );
          pushAuthorRanking(lines, scored);
        }
      }

      if (currentCommits.length > 0) {
        lines.push('');
        lines.push('*Commits in this build* (_error predates them, probably not the cause_):');
        for (const c of currentCommits.slice(0, 4)) {
          lines.push(
            `  - ${escapeSlack(commitAuthor(c))}: \`${shortSha(c)}\` ${escapeSlack(clip(commitTitle(c), 90))}`,
          );
        }
        const moreC = andMore(currentCommits.length, 4);
        if (moreC) lines.push(moreC);
      }
    } else if (currentCommits.length > 0) {
      const scored = scoreCommitsForError(currentCommits, errorForScoring);
      lines.push('');
      lines.push('*:bust_in_silhouette: Likely cause (error is new in this build):*');
      pushAuthorRanking(lines, scored);
    } else {
      lines.push('');
      lines.push('_No code changes in this build. Likely an infrastructure or environment issue._');
    }
  }

  return lines.join('\n');
}
