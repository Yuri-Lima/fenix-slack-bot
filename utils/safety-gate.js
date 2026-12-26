// The one table of what each Fenix capability may do: who it serves, what happens to text other people wrote before
// it reaches a model, and what it may change. Every Slack listener, agent tool, MCP tool and HTTP route of the MCP
// endpoint has an entry here, and
// policyErrors() checks the table against what Fenix really registers and hands its agent (tests/utils/safety-gate.test.js),
// so nothing new reaches people, a model or the outside without a policy. The gate's checks read this table
// (utils/content-check.js for `content`).

/**
 * Who a capability serves; anyone else gets a refusal or nothing.
 * - owner: `ownerIds` (isOwner)
 * - allowed: owners and `allowedUserIds` (isAllowed)
 * - holiday-reader: someone an owner shared their holidays with, in their DM (isHolidayReader)
 * - member: any full member of the workspace (saved passwords)
 * - bot: only the TeamCity or Grafana bot configured in fenix.config.json
 * - mcp: a caller of the MCP endpoint that signed in (mcp/server.js)
 * - gitlab: GitLab's webhook, by the signature on each delivery (integrations/gitlab-webhook.js)
 * - anyone: whoever can see it in Slack (App Home, feedback buttons)
 * @typedef {'owner' | 'allowed' | 'holiday-reader' | 'member' | 'bot' | 'mcp' | 'gitlab' | 'anyone'} Who
 */

/**
 * What happens to text other people or services wrote (messages, files, tickets, logs, pages) when it is about to
 * reach a model and looks like an instruction to it.
 * - none: no such text reaches a model
 * - label: it is passed, marked as suspicious
 * - block: it is left out, and the person is told why
 * @typedef {'none' | 'label' | 'block'} Content
 */

/**
 * The most a capability may change.
 * - none: it only reads
 * - reply: it answers only the person it serves (their DM, the thread, a modal, an ephemeral message)
 * - thread: it acts in its own thread (a reaction, feedback about the reply)
 * - confirmed: it changes something outside the thread only when the person clicks Confirm (confirmed())
 * - request: it records, or completes, a request that grants nothing until an owner approves it in Slack (an OAuth
 *   sign-in)
 * - direct: it changes something itself, for the people `who` names (owner commands, buttons, MCP sends)
 * @typedef {'none' | 'reply' | 'thread' | 'confirmed' | 'request' | 'direct'} Changes
 */

/**
 * @typedef {Object} Policy
 * @property {Who[]} who
 * @property {Content} content
 * @property {Changes} changes
 */

/**
 * @param {Who[]} who
 * @param {Content} content
 * @param {Changes} changes
 * @returns {Readonly<Policy>}
 */
const policy = (who, content, changes) => Object.freeze({ who, content, changes });

/** Tools that read from TeamCity, GitLab, Grafana and YouTrack: for the agent and for MCP callers. */
const READ = policy(['allowed', 'mcp'], 'label', 'none');

/**
 * Slack listeners, by the name of their handler function (listeners/*\/index.js).
 * @type {Readonly<Record<string, Readonly<Policy>>>}
 */
export const LISTENER_POLICY = Object.freeze({
  // Events
  handleMessage: policy(['owner', 'allowed', 'holiday-reader', 'member'], 'label', 'direct'),
  handleAppMentioned: policy(['owner', 'allowed', 'member'], 'label', 'direct'),
  handleAppHomeOpened: policy(['anyone'], 'none', 'reply'),
  handleTeamCityNotify: policy(['bot'], 'none', 'thread'),
  handleGrafanaNotify: policy(['bot'], 'none', 'thread'),
  handleTranslateWatch: policy(['owner'], 'label', 'reply'),
  // Shortcuts
  handleAskFenixShortcut: policy(['allowed'], 'none', 'reply'),
  handleYouTrackShortcut: policy(['allowed'], 'none', 'reply'),
  handleTranslateShortcut: policy(['owner'], 'label', 'reply'),
  handleSavePasswordShortcut: policy(['allowed'], 'none', 'reply'),
  // Modals
  handleAskFenixModal: policy(['allowed'], 'label', 'confirmed'),
  handleYouTrackTicketModal: policy(['allowed'], 'none', 'direct'),
  handlePasswordModal: policy(['allowed'], 'none', 'direct'),
  // Buttons
  handleConfirmDecision: policy(['allowed'], 'none', 'direct'),
  handleFeedbackButton: policy(['anyone'], 'none', 'thread'),
  handleGitlabMute: policy(['member'], 'none', 'direct'),
  handleHolidayDelete: policy(['owner'], 'none', 'direct'),
  handleMcpOAuthDecision: policy(['owner'], 'none', 'direct'),
  handleMcpSignOut: policy(['owner'], 'none', 'direct'),
  handleMcpSendDecision: policy(['owner'], 'none', 'direct'),
  handlePasswordSave: policy(['allowed'], 'none', 'direct'),
  handlePasswordShow: policy(['member'], 'none', 'reply'),
  handlePasswordDelete: policy(['allowed'], 'none', 'direct'),
  handleTranslateLanguage: policy(['owner'], 'label', 'reply'),
  handleTranslateStop: policy(['owner'], 'none', 'direct'),
  handleTranslateModalLanguage: policy(['owner'], 'label', 'reply'),
});

/**
 * Agent and MCP tools, by tool name. `who` says who gets the tool: the agent's tools by caller (agentToolsFor() in
 * agent/fenix.js), and `mcp` for those the MCP endpoint serves.
 * @type {Readonly<Record<string, Readonly<Policy>>>}
 */
export const TOOL_POLICY = Object.freeze({
  // In the run's own thread
  add_emoji_reaction: policy(['allowed'], 'none', 'thread'),
  mark_resolved: policy(['allowed'], 'none', 'thread'),
  save_user_feedback: policy(['allowed'], 'none', 'thread'),
  // YouTrack writes
  youtrack_create_issue: policy(['allowed'], 'none', 'confirmed'),
  youtrack_update_issue: policy(['allowed'], 'none', 'confirmed'),
  youtrack_attach_files: policy(['allowed'], 'none', 'confirmed'),
  // Holidays
  shared_holidays: policy(['allowed', 'holiday-reader'], 'none', 'none'),
  holidays: policy(['owner'], 'none', 'none'),
  holiday_book: policy(['owner'], 'none', 'confirmed'),
  // Their own Slack status
  slack_status: policy(['owner'], 'none', 'none'),
  slack_status_change: policy(['owner'], 'none', 'confirmed'),
  // Public channels' topics and descriptions
  slack_channel_topics: policy(['allowed'], 'label', 'none'),
  slack_channel_topics_change: policy(['allowed'], 'none', 'confirmed'),
  // Owner tools
  list_user_feedback: policy(['owner'], 'label', 'none'),
  feedback_stats: policy(['owner'], 'none', 'none'),
  usage_report: policy(['owner', 'mcp'], 'none', 'none'),
  grafana_ignore_hosts: policy(['owner'], 'none', 'confirmed'),
  budget_limits: policy(['owner'], 'none', 'confirmed'),
  // Reads (READ_TOOLS in agent/tools/index.js)
  teamcity_build_changes: READ,
  teamcity_build_details: READ,
  teamcity_build_failures: READ,
  teamcity_flaky_tests: READ,
  teamcity_flaky_trends: READ,
  teamcity_list_builds: READ,
  teamcity_list_configs: READ,
  teamcity_test_detail: READ,
  teamcity_test_timeline: READ,
  repo_list_files: READ,
  repo_read_file: READ,
  repo_recent_commits: READ,
  repo_search_code: READ,
  host_diagnose: READ,
  host_health: READ,
  host_logs: READ,
  youtrack_get_issue: READ,
  youtrack_my_issues: READ,
  youtrack_search: READ,
  // MCP only (createSlackMcpTools in agent/tools/index.js); sending needs the `send` scope and, for most callers, an
  // owner's Send click in Slack
  slack_channels: policy(['mcp'], 'label', 'none'),
  slack_users: policy(['mcp'], 'label', 'none'),
  slack_send_message: policy(['mcp'], 'none', 'direct'),
  slack_edit_message: policy(['mcp'], 'none', 'direct'),
});

/**
 * The MCP endpoint's HTTP routes, by name (MCP_ROUTES in mcp/server.js). `mcp` routes run only for a caller that
 * signed in; the OAuth routes are for anyone, since anyone can start a sign-in, and so may only ever make a request
 * an owner approves.
 * @type {Readonly<Record<string, Readonly<Policy>>>}
 */
export const ROUTE_POLICY = Object.freeze({
  health: policy(['anyone'], 'none', 'none'),
  resourceMetadata: policy(['anyone'], 'none', 'none'),
  authServerMetadata: policy(['anyone'], 'none', 'none'),
  register: policy(['anyone'], 'none', 'request'),
  authorize: policy(['anyone'], 'none', 'request'),
  authorizeStatus: policy(['anyone'], 'none', 'none'),
  token: policy(['anyone'], 'none', 'request'),
  uploads: policy(['mcp'], 'none', 'direct'),
  // Tells people about a failed pipeline, by rules; no model reads it
  gitlabWebhook: policy(['gitlab'], 'none', 'direct'),
  // The tools' results are checked by their own policy (TOOL_POLICY)
  mcp: policy(['mcp'], 'label', 'direct'),
});

/**
 * Text Fenix reads in code rather than through a tool, by what it is (the name a label calls it by), and what happens
 * when it looks like instructions to an AI: quoted Slack messages (contextText() in utils/slack-context.js), text files
 * (readSlackFiles() in utils/slack.js), and pages from links in a question (utils/web-context.js). Web pages are blocked:
 * anyone can write one, and the person can open it themselves.
 * @type {Readonly<Record<'Slack message' | 'file' | 'web page', Content>>}
 */
export const SOURCE_POLICY = Object.freeze({ 'Slack message': 'label', file: 'label', 'web page': 'block' });

/**
 * What Fenix really serves, for policyErrors().
 * @typedef {Object} Served
 * @property {string[]} listeners - the handler names registered with Slack
 * @property {readonly { name: string, auth: 'none' | 'mcp' | 'gitlab' }[]} routes - the MCP endpoint's HTTP routes,
 *   and who each checks the caller is
 * @property {{ owner: import('../agent/tools/confirmed.js').AgentTool[], allowed: import('../agent/tools/confirmed.js').AgentTool[], reader: import('../agent/tools/confirmed.js').AgentTool[] }} agent
 *   - the tools an agent run gets for an owner, an allowed user and a holiday reader
 * @property {{ name: string }[]} mcpReadOnly - tools every MCP caller gets
 * @property {{ name: string }[]} mcpSend - tools only callers with the `send` scope get
 * @property {(tool: import('../agent/tools/confirmed.js').AgentTool) => boolean} isConfirmed
 * @property {(tool: import('../agent/tools/confirmed.js').AgentTool) => boolean} isChecked - whether checkedTool()
 *   checks its results (utils/content-check.js)
 */

/**
 * Where the policy table and what Fenix serves disagree: a capability without a policy, a policy for one that is
 * gone, a tool given to people its `who` leaves out (or not given to people it names), a tool whose `changes` says
 * confirmed when confirmed() did not make it (or the other way round), a tool whose `content` says label or block
 * whose results are not checked, a read-only MCP tool that may change something, and a `direct` change for anyone or
 * a bot, and an HTTP route whose `who` disagrees with who it checks the caller is. Empty when they agree.
 * @param {Served} served
 * @returns {string[]}
 */
export function policyErrors({ listeners, routes, agent, mcpReadOnly, mcpSend, isConfirmed, isChecked }) {
  /** @type {string[]} */
  const errors = [];
  const listenerNames = new Set(listeners);
  for (const name of listenerNames) if (!LISTENER_POLICY[name]) errors.push(`listener ${name} has no policy`);
  for (const name of Object.keys(LISTENER_POLICY)) {
    if (!listenerNames.has(name)) errors.push(`listener ${name} has a policy but is not registered`);
  }

  const routeNames = new Set(routes.map((r) => r.name));
  for (const route of routes) {
    const p = ROUTE_POLICY[route.name];
    if (!p) errors.push(`route ${route.name} has no policy`);
    else if (p.who.join() !== (route.auth === 'none' ? 'anyone' : route.auth)) {
      errors.push(`route ${route.name}: the policy says ${p.who.join(', ')}, but it checks for ${route.auth}`);
    }
  }
  for (const name of Object.keys(ROUTE_POLICY)) {
    if (!routeNames.has(name)) errors.push(`route ${name} has a policy but is not served`);
  }

  const names = (/** @type {{ name: string }[]} */ tools) => new Set(tools.map((t) => t.name));
  const forOwner = names(agent.owner);
  const forAllowed = names(agent.allowed);
  const forReader = names(agent.reader);
  const forMcp = names([...mcpReadOnly, ...mcpSend]);
  const served = new Set([...forOwner, ...forAllowed, ...forReader, ...forMcp]);
  for (const name of served) if (!TOOL_POLICY[name]) errors.push(`tool ${name} has no policy`);

  for (const [name, p] of Object.entries(TOOL_POLICY)) {
    if (!served.has(name)) {
      errors.push(`tool ${name} has a policy but is not served`);
      continue;
    }
    const named = (/** @type {Who} */ who) => p.who.includes(who);
    // [who, may get it, must get it, gets it]: owners may have what allowed users have, and must have what is theirs
    /** @type {[Who, boolean, boolean, boolean][]} */
    const checks = [
      ['owner', named('owner') || named('allowed'), named('owner'), forOwner.has(name)],
      ['allowed', named('allowed'), named('allowed'), forAllowed.has(name)],
      ['holiday-reader', named('holiday-reader'), named('holiday-reader'), forReader.has(name)],
      ['mcp', named('mcp'), named('mcp'), forMcp.has(name)],
    ];
    for (const [who, may, must, gets] of checks) {
      if (must && !gets) errors.push(`tool ${name}: the policy names ${who}, who does not get it`);
      if (!may && gets) errors.push(`tool ${name}: ${who} gets it, but the policy does not name them`);
    }
  }

  for (const tool of [...agent.owner, ...agent.allowed, ...agent.reader]) {
    const p = TOOL_POLICY[tool.name];
    if (p && (p.changes === 'confirmed') !== isConfirmed(tool)) {
      errors.push(
        `tool ${tool.name}: the policy says ${p.changes}, but confirmed() ${isConfirmed(tool) ? 'made' : 'did not make'} it`,
      );
    }
  }
  /** Tools served somewhere with results that are not checked, each named once. */
  const unchecked = new Set(
    [...agent.owner, ...agent.allowed, ...agent.reader, ...mcpReadOnly, ...mcpSend]
      .filter(
        (t) => TOOL_POLICY[t.name] && TOOL_POLICY[t.name].content !== 'none' && !isChecked(/** @type {any} */ (t)),
      )
      .map((t) => t.name),
  );
  for (const name of unchecked) {
    errors.push(`tool ${name}: the policy says ${TOOL_POLICY[name].content}, but its results are not checked`);
  }
  for (const tool of mcpReadOnly) {
    const p = TOOL_POLICY[tool.name];
    if (p && p.changes !== 'none') errors.push(`tool ${tool.name} is served read-only but may change ${p.changes}`);
  }

  /** Who Fenix cannot tell apart, and so may never change anything directly for. @type {Who[]} */
  const unknown = ['anyone', 'bot'];
  for (const [kind, table] of /** @type {const} */ ([
    ['listener', LISTENER_POLICY],
    ['tool', TOOL_POLICY],
    ['route', ROUTE_POLICY],
  ])) {
    for (const [name, p] of Object.entries(table)) {
      if (p.changes === 'direct' && p.who.some((w) => unknown.includes(w))) {
        errors.push(`${kind} ${name} changes things directly for ${p.who.join(', ')}`);
      }
    }
  }
  return errors;
}
