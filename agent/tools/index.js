import { flakyTestsTool, flakyTrendsTool, testTimelineTool } from './flaky-tracker.js';
import { listFilesTool, readFileTool, recentCommitsTool, searchCodeTool } from './gitlab.js';
import { hostHealthTool, hostLogsTool } from './grafana.js';
import { createSlackChannelsTool, createSlackSendMessageTool, createSlackUsersTool, slackDirectory } from './slack.js';
import {
  getBuildChangesTool,
  getBuildDetailsTool,
  getBuildFailuresTool,
  getTestDetailTool,
  listBuildConfigsTool,
  listRecentBuildsTool,
} from './teamcity.js';
import { usageReportTool } from './usage.js';
import { createIssueTool, getIssueTool, myIssuesTool, searchIssuesTool, updateIssueTool } from './youtrack.js';

/** Tools that only read: the agent has them, and so does the MCP endpoint (mcp/server.js). */
const READ_TOOLS = [
  flakyTestsTool,
  flakyTrendsTool,
  getBuildChangesTool,
  getBuildDetailsTool,
  getBuildFailuresTool,
  getIssueTool,
  getTestDetailTool,
  hostHealthTool,
  hostLogsTool,
  listBuildConfigsTool,
  listFilesTool,
  listRecentBuildsTool,
  myIssuesTool,
  readFileTool,
  recentCommitsTool,
  searchCodeTool,
  searchIssuesTool,
  testTimelineTool,
];

/** Every static tool the agent can call: the read tools plus the ones that change YouTrack. Slack-bound and
 * owner-only tools are added per request in agent/fenix.js. */
export const ALL_TOOLS = [...READ_TOOLS, createIssueTool, updateIssueTool];

/**
 * Tools that only read data, exposed to Claude Code through the MCP server (mcp/server.js): the read tools and the
 * usage report. Only add a tool here (through READ_TOOLS) if it cannot change anything.
 */
export const READ_ONLY_TOOLS = [...READ_TOOLS, usageReportTool];

/**
 * Slack tools for the MCP server, sharing one cached workspace directory.
 * `readOnly` tools are served to every connection. `send(options)` builds slack_send_message for a
 * connection allowed to send (never OAuth sign-ins from Claude app connectors); its options say whether
 * messages wait for an owner's approval in Slack and how the connection attaches uploaded images.
 * @param {import('@slack/web-api').WebClient} client
 */
export function createSlackMcpTools(client) {
  const directory = slackDirectory(client);
  return {
    readOnly: [createSlackChannelsTool(directory), createSlackUsersTool(client, directory)],
    /** @param {import('./slack.js').SendToolOptions} [options] */
    send: (options) => createSlackSendMessageTool(client, directory, options),
  };
}
