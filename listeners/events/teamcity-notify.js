import { config } from '../../config.js';
import { analyzeBuild } from '../../integrations/build-analysis.js';
import { buildUrl, TC_BASE } from '../../integrations/teamcity.js';
import { recordBuildResults } from '../../utils/flaky-store.js';
import { errorText, shortTestName } from '../../utils/helpers.js';
import { recordUsage, ruleBasedRun } from '../../utils/usage-store.js';
import { formatAnalysis } from '../views/build-analysis-builder.js';

// TeamCity's Slack notification of a failed build: find the build in the message, analyse it
// (integrations/build-analysis.js) and reply in the thread with the write-up (listeners/views/build-analysis-builder.js).

const escapeRegExp = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Derived from buildUrl() so link format and link parsing cannot drift apart
const BUILD_URL_RE = TC_BASE
  ? new RegExp(escapeRegExp(buildUrl('CONFIG', 'BUILD')).replace('CONFIG', '([^/|>]+)').replace('BUILD', '(\\d+)'))
  : null;

/** @param {string} text */
function parseBuildUrl(text) {
  const match = BUILD_URL_RE && text.match(BUILD_URL_RE);
  if (!match) return null;
  return { configId: match[1], buildId: Number.parseInt(match[2], 10) };
}

/**
 * @param {import('@slack/bolt').AllMiddlewareArgs & import('@slack/bolt').SlackEventMiddlewareArgs<'message'>} args
 */
export async function handleTeamCityNotify({ client, event, logger }) {
  // TeamCity's notifications are bot messages: they carry bot_id and text
  const message = /** @type {{ bot_id?: string, text?: string, channel: string, ts: string }} */ (event);
  if (!config.teamcity.botId || message.bot_id !== config.teamcity.botId) return;
  if (!message.text?.includes('*failed*')) return;

  const parsed = parseBuildUrl(message.text);
  if (!parsed) return;

  const startedAt = Date.now();
  try {
    const analysis = await analyzeBuild(parsed.buildId, parsed.configId);

    const allTests = analysis.failures.testOccurrence || [];
    if (allTests.length > 0) {
      try {
        // recordBuildResults drops infra kills (details carry Jest's SIGKILL message)
        const results = allTests.map((t) => ({
          name: t.name || '',
          status: /** @type {const} */ ('FAILURE'),
          details: t.details,
        }));
        recordBuildResults(parsed.configId, parsed.buildId, analysis.details.number || '', results, shortTestName);
      } catch (storeErr) {
        logger.error(`Flaky store write failed: ${errorText(storeErr)}`);
      }
    }

    const message = formatAnalysis(analysis);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: message,
      unfurl_links: false,
    });
    void recordUsage(ruleBasedRun('teamcity', parsed.configId, startedAt));
  } catch (err) {
    logger.error(`TeamCity notify analysis failed for build ${parsed.buildId}: ${errorText(err)}`);
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `:warning: Could not analyze build ${parsed.buildId}: ${errorText(err)}`,
    });
  }
}
