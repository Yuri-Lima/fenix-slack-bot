import assert from 'node:assert';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

process.env.YOUTRACK_API_TOKEN = 'yt-test-token';
const { updateIssueTool } = await import('../../../agent/tools/youtrack.js');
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

describe('youtrack_update_issue', () => {
  it('sends the summary and the fields in one request, with the comment alongside', async () => {
    const r = await updateIssueTool.handler(
      { issue_id: 'dev-7', summary: 'New title', state: 'Fixed', comment: 'Done in !42' },
      {},
    );
    assert.ok(!r.isError);
    assert.match(r.content[0].text, /^\*\*DEV-7\*\* updated: summary updated, state → Fixed, comment added/);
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
    assert.deepStrictEqual(sent[1], { url: '/api/issues/DEV-7/comments', body: { text: 'Done in !42' } });
  });

  it('says so when there is nothing to update, without a request', async () => {
    const r = await updateIssueTool.handler({ issue_id: 'DEV-7' }, {});
    assert.ok(r.isError);
    assert.match(r.content[0].text, /Nothing to update/);
    assert.strictEqual(fetch.mock.callCount(), 0);
  });
});

describe('attachSlackFiles', () => {
  it('checks the issue ID before downloading anything', async () => {
    const files = [{ name: 'a.png', url: 'https://files.slack.com/a.png', size: 10 }];
    await assert.rejects(attachSlackFiles('xoxb-test', 'not an id', files), /Invalid issue ID/);
    assert.strictEqual(fetch.mock.callCount(), 0);
  });
});
