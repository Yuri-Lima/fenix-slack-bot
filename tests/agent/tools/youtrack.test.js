import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

process.env.YOUTRACK_API_TOKEN = 'yt-test-token';
const { createYouTrackWriteTools, myIssuesTool } = await import('../../../agent/tools/youtrack.js');
const { slackSurface } = await import('../../../chat/slack.js');
const { handleConfirmDecision } = await import('../../../listeners/actions/confirm-buttons.js');
const { attachSlackFiles, normalizeIssueId } = await import('../../../integrations/youtrack.js');

/** @type {ReturnType<typeof mock.method>} */
let fetch;
beforeEach(() => {
  fetch = mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ idReadable: 'DEV-7' })));
});
afterEach(() => fetch.mock.restore());

const calls = () =>
  fetch.mock.calls.map((c) => {
    const [url, init] = /** @type {any[]} */ (c.arguments);
    return { url: String(url).replace('https://acme.youtrack.cloud', ''), body: init.body && JSON.parse(init.body) };
  });

describe('normalizeIssueId', () => {
  it('accepts any case and spaces, and refuses anything else', () => {
    assert.strictEqual(normalizeIssueId(' dev-123 '), 'DEV-123');
    assert.throws(() => normalizeIssueId('DEV-12/../x'), /Invalid issue ID/);
  });
});

const client = {
  token: 'xoxb-test',
  chat: {
    postMessage: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
    postEphemeral: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
    update: mock.fn(async (/** @type {any} */ _m) => ({ ok: true })),
  },
};
const logger = { info: () => {}, error: () => {} };
const last = (/** @type {any} */ fn) => fn.mock.calls.at(-1)?.arguments[0];

/** A YouTrack tool of a run for `userId`. */
const toolFor = (/** @type {string} */ name, userId = 'U0ALLOWED', may = (/** @type {string} */ _id) => true) => {
  const surface = slackSurface(/** @type {any} */ ({ client, channelId: 'C1', threadTs: '1.0', messageTs: '1.0' }));
  const deps = { surface, client, channelId: 'C1', threadTs: '1.0', userId, userName: 'Dana' };
  return /** @type {any} */ (createYouTrackWriteTools(/** @type {any} */ (deps), may).find((t) => t.name === name));
};
/** Click a button of the confirmation posted last. */
const click = (userId = 'U0ALLOWED', action_id = 'agent_confirm') => {
  const { value } = last(client.chat.postMessage).blocks.find((/** @type {any} */ b) => b.type === 'actions')
    .elements[0];
  return handleConfirmDecision(
    /** @type {any} */ ({
      ack: async () => {},
      body: { user: { id: userId }, actions: [{ action_id, value }], channel: { id: 'C1' }, message: { ts: '2.0' } },
      client,
      logger,
    }),
  );
};
/** What the last confirmation shows. */
const shownText = () =>
  last(client.chat.postMessage)
    .blocks.map((/** @type {any} */ b) => b.text?.text ?? '')
    .join('\n');

describe('youtrack_update_issue', () => {
  it('changes nothing until the person it works for confirms the exact change', async () => {
    const r = await toolFor('youtrack_update_issue').handler(
      { issue_id: 'dev-7', summary: 'New title', state: 'Fixed', comment: 'Done in !42 <!channel>' },
      {},
    );
    assert.match(r.content[0].text, /^Not done yet/);
    assert.strictEqual(fetch.mock.callCount(), 0);
    assert.match(shownText(), /DEV-7[\s\S]*Title → New title[\s\S]*State → Fixed[\s\S]*>Done in !42 &lt;!channel&gt;/);

    await click('U0STRANGER');
    assert.strictEqual(fetch.mock.callCount(), 0);
    assert.match(last(client.chat.postEphemeral).text, /Only <@U0ALLOWED> can decide/);

    await click();
    assert.match(
      last(client.chat.update).text,
      /confirmed\. \*DEV-7\* updated: summary updated, state → Fixed, comment added/,
    );
    const sent = calls();
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(sent[0], {
      url: '/api/issues/DEV-7?fields=idReadable',
      body: {
        summary: 'New title',
        customFields: [
          { name: 'State', $type: 'StateIssueCustomField', value: { name: 'Fixed', $type: 'StateBundleElement' } },
        ],
      },
    });
    assert.deepStrictEqual(sent[1], {
      url: '/api/issues/DEV-7/comments',
      body: { text: 'Done in !42 <!channel>\n\n_Asked for by Dana in Slack, written by Fenix._' },
    });

    await click();
    assert.strictEqual(fetch.mock.callCount(), 2, 'a second click does nothing');
    assert.match(last(client.chat.update).text, /expired or was already decided/);
  });

  it('signs a field change without a comment with a comment that says what changed and who asked', async () => {
    await toolFor('youtrack_update_issue').handler({ issue_id: 'DEV-7', state: 'Fixed', priority: 'Major' }, {});
    assert.match(shownText(), /A comment says what changed: Asked for by Dana/);
    await click();
    assert.deepStrictEqual(calls()[1], {
      url: '/api/issues/DEV-7/comments',
      body: { text: '_Changed state, priority. Asked for by Dana in Slack, written by Fenix._' },
    });
  });

  it('changes nothing when cancelled, or when the person may no longer', async () => {
    await toolFor('youtrack_update_issue').handler({ issue_id: 'DEV-7', state: 'Fixed' }, {});
    await click('U0ALLOWED', 'agent_cancel');
    await toolFor('youtrack_update_issue', 'U0ALLOWED', () => false).handler({ issue_id: 'DEV-7', state: 'Fixed' }, {});
    await click();
    assert.strictEqual(fetch.mock.callCount(), 0);
    assert.match(last(client.chat.update).text, /Cancelled/);
  });

  it('refuses other projects and empty changes without asking', async () => {
    const asked = client.chat.postMessage.mock.callCount();
    const tool = toolFor('youtrack_update_issue');
    const other = await tool.handler({ issue_id: 'HR-7', comment: 'x' }, {});
    const empty = await tool.handler({ issue_id: 'DEV-7' }, {});
    assert.match(other.content[0].text, /only changes issues of project DEV/);
    assert.match(empty.content[0].text, /Nothing to update/);
    assert.ok(other.isError && empty.isError);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), asked);
    assert.strictEqual(fetch.mock.callCount(), 0);
  });

  it('stops asking when too many changes wait for one person', async () => {
    const tool = toolFor('youtrack_update_issue', 'U0BUSY');
    const answers = [];
    for (let i = 0; i < 12; i++) answers.push(await tool.handler({ issue_id: 'DEV-7', state: 'Fixed' }, {}));
    assert.strictEqual(answers.filter((r) => r.isError).length, 2);
  });
});

describe('youtrack_create_issue', () => {
  it('shows all of it, creates it in the configured project and says who asked', async () => {
    const description = `${'long text '.repeat(500)}END`;
    await toolFor('youtrack_create_issue').handler({ summary: 'Broken', description, project: 'HR' }, {});
    assert.match(shownText(), /Create a YouTrack ticket in DEV\*: Broken/);
    assert.ok(shownText().includes('END'), 'nothing of it is hidden');
    await click();
    const [{ body }] = calls();
    assert.strictEqual(body.project.shortName, 'DEV');
    assert.ok(body.description.endsWith('END\n\n_Asked for by Dana in Slack, written by Fenix._'));
  });
});

describe('youtrack_my_issues', () => {
  it('takes a login and a state, not a query', () => {
    const { assignee, state } = /** @type {any} */ (myIssuesTool.inputSchema);
    assert.ok(assignee.safeParse('jane.doe').success && state.safeParse('In Progress').success);
    assert.ok(!assignee.safeParse('me project: HR').success && !state.safeParse('Open} project: {HR').success);
  });
});

describe('attachSlackFiles', () => {
  it('checks the issue ID before downloading anything', async () => {
    const files = [{ name: 'a.png', url: 'https://files.slack.com/a.png', size: 10 }];
    await assert.rejects(attachSlackFiles('xoxb-test', 'not an id', files), /Invalid issue ID/);
    assert.strictEqual(fetch.mock.callCount(), 0);
  });
});
