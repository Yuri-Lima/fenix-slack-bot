import { closeDb, db } from './utils/db.js';
import { errorText } from './utils/helpers.js';
import { flushJsonWrites } from './utils/json-file.js';
import 'dotenv/config';

import { App, LogLevel } from '@slack/bolt';

import { startConversationSweep } from './agent/sessions.js';
import { registerListeners } from './listeners/index.js';
import { startMcpServer } from './mcp/server.js';
import { startBillingSync } from './utils/billing.js';
import { startHolidayReminders } from './utils/holiday-reminders.js';
import { startPasswordSweep } from './utils/password-store.js';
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
  // Writes still queued (usage lines, flaky-test logs) land before the process ends
  const flushed = await Promise.allSettled([flushUsage(), flushJsonWrites()]);
  for (const r of flushed) if (r.status === 'rejected') app.logger.error(`Shutdown write failed: ${r.reason}`);
  closeDb();
  process.exit(0);
});

(async () => {
  // Open the database now, so a problem with it stops the start rather than a reply
  db();
  await app.start();
  app.logger.info('Fenix is running!');
  mcpServer = startMcpServer(app.logger, app.client);
  startBillingSync(app.logger);
  startPasswordSweep(app.logger);
  startConversationSweep(app.logger);
  startHolidayReminders(app.client, app.logger);
})().catch((err) => {
  console.error('Failed to start Fenix:', err);
  process.exit(1);
});
