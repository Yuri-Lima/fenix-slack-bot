import { errorText } from './utils/helpers.js';
import 'dotenv/config';

import { App, LogLevel } from '@slack/bolt';

import { registerListeners } from './listeners/index.js';
import { flushOAuthStore } from './mcp/oauth.js';
import { startMcpServer } from './mcp/server.js';
import { startBillingSync } from './utils/billing.js';
import { flushFailureLog } from './utils/flaky-store.js';
import { flushUsage } from './utils/usage-store.js';

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
  ignoreSelf: false,
});

registerListeners(app);

process.on('unhandledRejection', (reason) => {
  app.logger.error(`Unhandled rejection: ${reason}`);
});

process.on('uncaughtException', (err) => {
  app.logger.error(`Uncaught exception: ${errorText(err)}`);
  process.exit(1);
});

/** @type {import('node:http').Server | null} */
let mcpServer = null;

process.on('SIGTERM', async () => {
  app.logger.info('SIGTERM received, draining...');
  await app.stop();
  mcpServer?.close();
  // Writes still queued (usage lines, flaky-test logs, OAuth token rotations) land before the process ends; a lost
  // token rotation would sign a Claude connector out
  const flushed = await Promise.allSettled([flushUsage(), flushFailureLog(), flushOAuthStore()]);
  for (const r of flushed) if (r.status === 'rejected') app.logger.error(`Shutdown write failed: ${r.reason}`);
  process.exit(0);
});

(async () => {
  await app.start();
  app.logger.info('Fenix is running!');
  mcpServer = startMcpServer(app.logger, app.client);
  startBillingSync(app.logger);
})().catch((err) => {
  console.error('Failed to start Fenix:', err);
  process.exit(1);
});
