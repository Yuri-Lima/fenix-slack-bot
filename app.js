// First, so .env is loaded before any module reads the environment (config.js reads FENIX_CONFIG as it loads)
import 'dotenv/config';

import { App, LogLevel } from '@slack/bolt';
import { AGENT_TIMEOUT_MS } from './agent/fenix.js';
import { startConversationSweep } from './agent/sessions.js';
import { startGitlabNotify } from './jobs/gitlab-notify.js';
import { startHolidayReminders } from './jobs/holiday-reminders.js';
import { startStatusSchedule } from './jobs/slack-status.js';
import { registerListeners } from './listeners/index.js';
import { startMcpServer } from './mcp/server.js';
import { startBillingSync } from './utils/billing.js';
import { closeDb, db } from './utils/db.js';
import { importFlakyLogs } from './utils/flaky-store.js';
import { errorText } from './utils/helpers.js';
import { drain, track } from './utils/in-flight.js';
import { startPasswordSweep } from './utils/password-store.js';
import { importUsageLogs } from './utils/usage-store.js';

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
  ignoreSelf: false,
});

// Everything a listener does is waited for before a restart (utils/in-flight.js)
app.use(({ next }) => track(next()));
registerListeners(app);

process.on('unhandledRejection', (reason) => {
  app.logger.error(`Unhandled rejection: ${errorText(reason)}`);
});

process.on('uncaughtException', (err) => {
  app.logger.error(`Uncaught exception: ${errorText(err)}`);
  process.exit(1);
});

/** @type {import('node:http').Server | null} */
let mcpServer = null;

/** Longest wait for running work at a stop: an agent run and its answer. TimeoutStopSec in deploy/hardening.conf is longer. */
const DRAIN_MS = AGENT_TIMEOUT_MS + 10_000;

/**
 * Stop taking events and MCP requests, finish what is running, close the database, then exit, even when stopping fails.
 * @param {string} signal
 */
async function shutdown(signal) {
  app.logger.info(`${signal} received, draining...`);
  try {
    await app.stop();
  } catch (e) {
    app.logger.error(`Could not stop the Slack app cleanly: ${errorText(e)}`);
  } finally {
    const server = mcpServer;
    if (server) void track(new Promise((resolve) => server.close(resolve)));
    const left = await drain(DRAIN_MS);
    if (left) app.logger.warn(`Stopped with ${left} tasks unfinished`);
    closeDb();
    process.exit(0);
  }
}
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('SIGINT', () => void shutdown('SIGINT'));

(async () => {
  // Open the database now, so a problem with it stops the start rather than a reply
  db();
  const imported = importUsageLogs();
  if (imported) app.logger.info(`Usage log: imported ${imported} runs from the JSONL files into the database`);
  const flakyRuns = importFlakyLogs();
  if (flakyRuns) app.logger.info(`Failure log: imported ${flakyRuns} test runs from the JSON files into the database`);
  await app.start();
  app.logger.info('Fenix is running!');
  mcpServer = startMcpServer(app.logger, app.client, startGitlabNotify(app.client, app.logger));
  startBillingSync(app.logger);
  startPasswordSweep(app.logger);
  startConversationSweep(app.logger);
  startHolidayReminders(app.client, app.logger);
  void startStatusSchedule(app.client, app.logger);
})().catch((err) => {
  console.error('Failed to start Fenix:', err);
  process.exit(1);
});
