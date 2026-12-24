import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { config } from '../../config.js';
import {
  buildChanges,
  buildDurationMs,
  buildStatusEmoji,
  buildUrl,
  changedFiles,
  commitAuthor,
  commitTitle,
  getBuild,
  isRunning,
  listBuildConfigs,
  listBuilds,
  parseTcDate,
  shortSha,
  triggeredBy,
} from '../../integrations/teamcity.js';
import { failedTests } from '../../integrations/test-history.js';
import { clip, formatDuration, seconds, textResult, toolError } from '../../utils/helpers.js';
import { maskSecrets } from '../../utils/mask-secrets.js';
import { clock, dayLabel, parseLocalTime } from '../../utils/time.js';

/** Example config ID for tool descriptions, from the deployment's key configs. */
export const EXAMPLE_CONFIG = config.teamcity.keyConfigs[0]?.id || 'Project_Build';

/** "Common configs: ..." sentence for tool descriptions, empty when none are configured. */
export const KEY_CONFIGS_HINT = config.teamcity.keyConfigs.length
  ? `Common configs: ${config.teamcity.keyConfigs.map((c) => `${c.id} (${c.description})`).join(', ')}. `
  : '';

export const listRecentBuildsTool = tool(
  'teamcity_list_builds',
  'List recent builds for a TeamCity build configuration. ' +
    KEY_CONFIGS_HINT +
    'Each line links the build and says when it started; one still running says so, with its result so far. Use ' +
    'this to check recent CI status, find a specific build, or count builds in a period with `since` (raise `count` to 100 so none are left out).',
  {
    config_id: z
      .string()
      .describe(`Build configuration ID, e.g. '${EXAMPLE_CONFIG}'. Omit for all configs.`)
      .optional(),
    count: z.number().int().min(1).max(100).describe('Number of builds to return (default 5).').optional(),
    status: z
      .enum(['SUCCESS', 'FAILURE', 'any'])
      .describe("Filter by status: 'SUCCESS', 'FAILURE', or 'any' (default 'any').")
      .optional(),
    since: z
      .string()
      .describe(
        `Only builds started at or after this time, "YYYY-MM-DD HH:MM" in ${config.timeZone}, e.g. 24 hours before the ` +
          'time the question was sent.',
      )
      .optional(),
  },
  async ({ config_id, count = 5, status = 'any', since }) => {
    try {
      const sinceSec = since === undefined ? undefined : parseLocalTime(since);
      if (sinceSec === null) return textResult(`"${since}" is not a time; use "YYYY-MM-DD HH:MM".`, true);
      const builds = await listBuilds({
        configId: config_id,
        count,
        status: status === 'any' ? undefined : status,
        sinceSec,
        // A running build has no result to filter by yet
        running: status === 'any',
      });
      if (builds.length === 0) return textResult('No builds found matching the criteria.');
      const lines = builds.map((b) => {
        const config = b.buildType?.name || b.buildType?.id || '';
        const started = parseTcDate(b.startDate) / 1000;
        const when = started ? `${dayLabel(started)} ${clock(started)} — ` : '';
        const result = `${isRunning(b) ? 'still running, so far: ' : ''}${b.statusText || b.status}`;
        return `${buildStatusEmoji(b)} **[#${b.number}](${buildUrl(b.buildType?.id, b.id)})** (id:${b.id}) ${when}${config} — ${result} — triggered by ${triggeredBy(b)}`;
      });
      // A full page may have left builds out, so a count from it is only a lower bound
      if (builds.length === count) lines.push(`(Only the newest ${count}; there may be more.)`);
      return textResult(lines.join('\n'));
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);

export const getBuildDetailsTool = tool(
  'teamcity_build_details',
  'Get detailed information about a specific TeamCity build, including status, duration, and trigger info.',
  {
    build_id: z.number().describe('The numeric build ID (e.g. 45628).'),
  },
  async ({ build_id }) => {
    try {
      const b = await getBuild(build_id);
      const ms = buildDurationMs(b);
      const text =
        `${buildStatusEmoji(b)} **Build #${b.number}** (id:${b.id})\n` +
        `**Config:** ${b.buildType?.name || b.buildType?.id}\n` +
        `**Status:** ${b.statusText || b.status}\n` +
        `**State:** ${b.state}\n` +
        `**Triggered by:** ${triggeredBy(b)}\n` +
        `**Agent:** ${b.agent?.name || '?'}\n` +
        `**Duration:** ${ms === null ? '?' : formatDuration(ms / 1000)}\n` +
        `**Link:** ${buildUrl(b.buildType?.id, b.id)}`;
      return textResult(text);
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);

export const getBuildFailuresTool = tool(
  'teamcity_build_failures',
  'Get the list of failed tests from a specific TeamCity build. Shows test names and whether each failure is new ' +
    'or pre-existing. Test workers the host killed (out of memory) are listed apart: they are not test failures.',
  {
    build_id: z.number().describe('The numeric build ID (e.g. 45628).'),
    new_only: z.boolean().describe('If true, only return NEW failures (not pre-existing). Default false.').optional(),
  },
  async ({ build_id, new_only = false }) => {
    try {
      const { tests, infraKills, total } = await failedTests(build_id, { newOnly: new_only });
      const killed = infraKills.length
        ? `\n\n:skull: ${infraKills.length} test worker(s) killed by the host (out of memory), not test failures: ${infraKills.map((t) => t.name).join(', ')}`
        : '';
      if (tests.length === 0) {
        return textResult((new_only ? 'No new failures in this build.' : 'No test failures in this build.') + killed);
      }
      const lines = tests.map((t) => {
        const tag = t.newFailure ? ':red_circle: NEW' : ':large_yellow_circle: PRE';
        const dur = t.duration ? ` (${seconds(t.duration)})` : '';
        return `${tag} — ${t.name}${dur}`;
      });
      const summary = `**${total} failed tests** (${tests.filter((t) => t.newFailure).length} new):\n\n`;
      return textResult(summary + lines.join('\n') + killed);
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);

export const getBuildChangesTool = tool(
  'teamcity_build_changes',
  'Get the list of code changes (commits) included in a specific TeamCity build. Shows who committed what.',
  {
    build_id: z.number().describe('The numeric build ID (e.g. 45628).'),
  },
  async ({ build_id }) => {
    try {
      const changes = await buildChanges(build_id);
      if (changes.length === 0) return textResult('No changes found in this build.');
      const lines = changes.map(
        (c) => `**${commitAuthor(c)}** \`${shortSha(c)}\` — ${commitTitle(c)} (${changedFiles(c).length} files)`,
      );
      return textResult(`**${changes.length} change(s):**\n\n${lines.join('\n')}`);
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);

/** Failed tests whose details one substring search fetches. */
const MAX_DETAIL_MATCHES = 5;

export const getTestDetailTool = tool(
  'teamcity_test_detail',
  'Get the full error details for a specific failed test in a build. Useful for diagnosing why a test failed.',
  {
    build_id: z.number().describe('The numeric build ID.'),
    test_name: z.string().describe('Exact test name or a substring to search for.'),
  },
  async ({ build_id, test_name }) => {
    try {
      const failed = (/** @type {{ tests: any[], infraKills: any[] }} */ r) => [...r.tests, ...r.infraKills];
      let tests = failed(await failedTests(build_id, { name: test_name, details: true }));
      if (tests.length === 0) {
        // Substring match: list failure names only, then fetch details for the matches
        const wanted = test_name.toLowerCase();
        const names = failed(await failedTests(build_id))
          .map((t) => t.name || '')
          .filter((n) => n.toLowerCase().includes(wanted))
          .slice(0, MAX_DETAIL_MATCHES);
        const detailed = await Promise.all(names.map((n) => failedTests(build_id, { name: n, details: true })));
        tests = detailed.flatMap(failed);
      }
      if (tests.length === 0) return textResult(`No failed test matching "${test_name}" found in build ${build_id}.`);
      const lines = tests.map((t) => {
        const details = t.details ? clip(maskSecrets(t.details), 1500) : 'No details available';
        return `**${t.name}**\nNew failure: ${t.newFailure ? 'Yes' : 'No'}\n\`\`\`\n${details}\n\`\`\``;
      });
      return textResult(lines.join('\n\n'));
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);

export const listBuildConfigsTool = tool(
  'teamcity_list_configs',
  'List available TeamCity build configurations (projects/pipelines). Useful when you need to find the right config ID.',
  {
    query: z.string().describe("Optional filter text to search config names (e.g. 'e2e', 'front', 'back').").optional(),
  },
  async ({ query }) => {
    try {
      const q = query?.toLowerCase();
      const configs = (await listBuildConfigs()).filter(
        (c) => !q || [c.name, c.id, c.projectName].some((v) => (v || '').toLowerCase().includes(q)),
      );
      if (configs.length === 0)
        return textResult(query ? `No configs matching "${query}".` : 'No build configs found.');
      return textResult(configs.map((c) => `\`${c.id}\` — ${c.name} (${c.projectName})`).join('\n'));
    } catch (e) {
      return toolError('TeamCity error', e);
    }
  },
);
