import assert from 'node:assert';
import { readdirSync, rmSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';

const { config, resolvePath } = await import('../../config.js');
// A folder of its own: an owner shares their holidays, so shared_holidays is served
config.dataDir = `${config.dataDir}/safety-gate-test`;
const { agentToolsFor } = await import('../../agent/fenix.js');
const { slackSurface } = await import('../../chat/slack.js');
const { isConfirmed } = await import('../../agent/tools/confirmed.js');
const { createSlackMcpTools, READ_ONLY_TOOLS } = await import('../../agent/tools/index.js');
const { registerListeners } = await import('../../listeners/index.js');
const { isChecked } = await import('../../utils/content-check.js');
const { saveSettings, shareHolidays } = await import('../../utils/holiday-store.js');
const { MCP_ROUTES } = await import('../../mcp/server.js');
const { LISTENER_POLICY, policyErrors, ROUTE_POLICY, TOOL_POLICY } = await import('../../utils/safety-gate.js');

before(() => {
  saveSettings('U0OWNER', { daysPerYear: 28, region: 'ES-AS' });
  for (const reader of ['U0ALLOWED', 'U0READER']) shareHolidays('U0OWNER', reader, true);
});
after(() => rmSync(resolvePath(config.dataDir), { recursive: true, force: true }));

/** Every function the listener modules export, by its export name (some handlers are made by ownerDecision()). */
async function exportNames() {
  /** @type {Map<unknown, string>} */
  const byFunction = new Map();
  for (const dir of ['actions', 'events', 'shortcuts', 'views']) {
    const url = new URL(`../../listeners/${dir}/`, import.meta.url);
    for (const file of readdirSync(url).filter((f) => f.endsWith('.js'))) {
      for (const [name, value] of Object.entries(await import(new URL(file, url).href))) {
        if (typeof value === 'function') byFunction.set(value, name);
      }
    }
  }
  return byFunction;
}

/** The handlers every listener registers with Slack, by export name, read through a stand-in for the Bolt app. */
async function registeredListeners() {
  const names = await exportNames();
  /** @type {string[]} */
  const registered = [];
  const record = (/** @type {unknown} */ _id, /** @type {Function} */ handler) =>
    registered.push(names.get(handler) ?? `(unexported ${handler.name || 'function'})`);
  registerListeners(/** @type {any} */ ({ event: record, action: record, shortcut: record, view: record }));
  return registered;
}

/** The tools an agent run gets for this person. @param {string} userId */
const toolsFor = (userId) =>
  agentToolsFor(
    /** @type {any} */ ({
      surface: slackSurface(/** @type {any} */ ({ client: {}, channelId: 'D1', threadTs: '1.0', messageTs: '1.0' })),
      client: {},
      channelId: 'D1',
      threadTs: '1.0',
      messageTs: '1.0',
      userId,
      userName: 'Dana',
    }),
  );

/** What Fenix really serves, as the gate checks it. */
async function served() {
  const slack = createSlackMcpTools(/** @type {any} */ ({}));
  return {
    listeners: await registeredListeners(),
    routes: MCP_ROUTES,
    agent: { owner: toolsFor('U0OWNER'), allowed: toolsFor('U0ALLOWED'), reader: toolsFor('U0READER') },
    mcpReadOnly: [...READ_ONLY_TOOLS, ...slack.readOnly],
    mcpSend: slack.send(),
    isConfirmed,
    isChecked,
  };
}

describe('the safety gate policy table', () => {
  it('has exactly one policy for every listener, agent tool and MCP tool Fenix serves, and they agree', async () => {
    assert.deepStrictEqual(policyErrors(await served()), []);
  });

  it('gives a holiday reader nothing but shared_holidays', () => {
    assert.deepStrictEqual(
      toolsFor('U0READER').map((t) => t.name),
      ['shared_holidays'],
    );
  });

  it('names a listener or tool that has no policy, and a policy for one that is gone', async () => {
    const real = await served();
    const errors = policyErrors({
      ...real,
      listeners: [...real.listeners.filter((n) => n !== 'handleFeedbackButton'), 'handleSomethingNew'],
      mcpReadOnly: [...real.mcpReadOnly, { name: 'web_fetch' }],
    });
    assert.deepStrictEqual(errors.sort(), [
      'listener handleFeedbackButton has a policy but is not registered',
      'listener handleSomethingNew has no policy',
      'tool web_fetch has no policy',
    ]);
  });

  it('notices a tool given to people its policy leaves out', async () => {
    const real = await served();
    const ownerOnly = real.agent.owner.find((t) => t.name === 'budget_limits');
    const errors = policyErrors({
      ...real,
      agent: { ...real.agent, allowed: [...real.agent.allowed, /** @type {any} */ (ownerOnly)] },
    });
    assert.deepStrictEqual(errors, ['tool budget_limits: allowed gets it, but the policy does not name them']);
  });

  it('notices a write tool that is not behind Confirm, and a read-only MCP tool that may change something', async () => {
    const real = await served();
    const unconfirmed = real.agent.owner.map((t) => (t.name === 'holiday_book' ? { ...t } : t));
    const errors = policyErrors({
      ...real,
      agent: { ...real.agent, owner: unconfirmed },
      isConfirmed: (t) => t.name !== 'holiday_book' && isConfirmed(t),
      mcpReadOnly: [...real.mcpReadOnly, ...real.mcpSend.slice(0, 1)],
    });
    assert.deepStrictEqual(errors, [
      'tool holiday_book: the policy says confirmed, but confirmed() did not make it',
      'tool slack_send_message is served read-only but may change direct',
    ]);
  });

  it('notices a tool whose results should be checked but are not', async () => {
    const real = await served();
    const errors = policyErrors({ ...real, isChecked: (t) => t.name !== 'youtrack_get_issue' && isChecked(t) });
    assert.deepStrictEqual(errors, ['tool youtrack_get_issue: the policy says label, but its results are not checked']);
  });

  it('names an MCP route without a policy, and one whose sign-in disagrees with its policy', async () => {
    const real = await served();
    const errors = policyErrors({
      ...real,
      routes: [
        ...real.routes
          .filter((r) => r.name !== 'health')
          .map((r) => (r.name === 'uploads' ? { ...r, auth: false } : r)),
        { name: 'debug', auth: false },
      ],
    });
    assert.deepStrictEqual(errors.sort(), [
      'route debug has no policy',
      'route health has a policy but is not served',
      'route uploads: the policy says mcp, but it does not need a sign-in',
    ]);
  });

  it('never lets anyone or a bot change something directly', () => {
    for (const table of [LISTENER_POLICY, TOOL_POLICY, ROUTE_POLICY]) {
      for (const [name, p] of Object.entries(table)) {
        if (p.changes === 'direct') {
          assert.ok(!p.who.includes('anyone') && !p.who.includes('bot'), `${name} changes things directly for anyone`);
        }
      }
    }
  });
});
