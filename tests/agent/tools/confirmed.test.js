import assert from 'node:assert';
import { describe, it, mock } from 'node:test';
import { createConfirmedIgnoreHostsTool } from '../../../agent/tools/grafana.js';
import { createConfirmedBudgetLimitsTool } from '../../../agent/tools/usage.js';
import { slackSurface } from '../../../chat/slack.js';
import { sectionChunks } from '../../../listeners/views/blocks.js';
import { budgetOverrides } from '../../../utils/budget-overrides-store.js';
import { addedIgnoreParts, removeIgnorePart } from '../../../utils/ignore-hosts-store.js';
import { takeAction } from '../../../utils/pending-actions.js';

const postMessage = mock.fn(async (/** @type {any} */ _m) => ({ ok: true }));
const client = /** @type {any} */ ({ chat: { postMessage } });
const deps = /** @type {any} */ ({
  surface: slackSurface({ client, channelId: 'C1', threadTs: '1.0', messageTs: '1.0' }),
  client,
  channelId: 'C1',
  threadTs: '1.0',
  userId: 'U0OWNER',
  userName: 'Owner',
});
const last = () => postMessage.mock.calls.at(-1)?.arguments[0];
const shown = () =>
  last()
    .blocks.map((/** @type {any} */ b) => b.text?.text ?? '')
    .join('\n');
const action = () => {
  const { value } = last().blocks.find((/** @type {any} */ b) => b.type === 'actions').elements[0];
  return /** @type {any} */ (takeAction(value, 'U0OWNER'));
};
const call = async (/** @type {any} */ tool, /** @type {object} */ args) => {
  const r = await tool.handler(args, {});
  return { text: r.content[0].text, isError: Boolean(r.isError) };
};

describe('owner tools of the agent', () => {
  const limits = createConfirmedBudgetLimitsTool(
    deps,
    () => true,
    async (id) => `Name <${id}>`,
  );
  const ignore = createConfirmedIgnoreHostsTool(deps, () => true);

  it('changes limits only on the click', async () => {
    const before = JSON.stringify(budgetOverrides());
    const r = await call(limits, { action: 'set', person: 'U0ALLOWED', daily_usd: 0.001 });
    assert.match(r.text, /^Not done yet/);
    assert.strictEqual(JSON.stringify(budgetOverrides()), before);
    assert.match(shown(), /Set the spending limits\* of \*Name &lt;U0ALLOWED&gt;\* \(U0ALLOWED\): \$0\.001 a day/);
    assert.strictEqual(action().name, 'budget_limits');
  });

  it('excludes servers only on the click, and lists at once', async () => {
    await call(ignore, { action: 'add', part: 'Prod-DB-01' });
    assert.ok(!addedIgnoreParts().some((a) => a.part === 'prod-db-01'));
    assert.match(shown(), /every server whose name contains `prod-db-01`, until removed/);
    const held = action();
    assert.strictEqual(held.may('U0OWNER'), true);
    removeIgnorePart('prod-db-01');
    const asked = postMessage.mock.callCount();
    await call(ignore, { action: 'list' });
    assert.strictEqual(postMessage.mock.callCount(), asked);
  });

  it('refuses what could not be done without asking', async () => {
    const asked = postMessage.mock.callCount();
    assert.ok((await call(ignore, { action: 'add', part: 'x`y' })).isError);
    assert.ok((await call(limits, { action: 'set', person: 'U0ALLOWED' })).isError);
    assert.ok((await call(limits, { action: 'reset' })).isError);
    assert.strictEqual(postMessage.mock.callCount(), asked);
  });

  it('refuses before asking what the change itself would refuse', async () => {
    const asked = postMessage.mock.callCount();
    const refused = async (/** @type {any} */ tool, /** @type {object} */ args, /** @type {RegExp} */ why) => {
      const r = await call(tool, args);
      assert.ok(r.isError, JSON.stringify(args));
      assert.match(r.text, why);
    };
    await refused(ignore, { action: 'add', part: 'web-9', duration: '2h', until: 'tomorrow' }, /not both/);
    await refused(ignore, { action: 'add', part: 'web-9', until: 'someday' }, /./);
    await refused(ignore, { action: 'remove', part: 'never-added' }, /is not excluded/);
    await refused(limits, { action: 'set', person: 'U0ALLOWED', daily_usd: 5000 }, /at most/);
    await refused(limits, { action: 'set', person: 'U0ALLOWED', daily_usd: 5, until: 'someday' }, /./);
    await refused(limits, { action: 'reset', person: 'U0ALLOWED' }, /default limits|fenix\.config\.json/);
    assert.strictEqual(postMessage.mock.callCount(), asked);
  });

  it('shows when a change ends as Fenix read it', async () => {
    await call(ignore, { action: 'add', part: 'web-9', duration: '2h' });
    assert.match(shown(), /every server whose name contains `web-9`, until /);
    assert.doesNotMatch(shown(), /2h/);
  });

  it('drops a change that could not be shown', async () => {
    postMessage.mock.mockImplementationOnce(async () => {
      throw new Error('no_access');
    });
    const r = await call(ignore, { action: 'add', part: 'web-9' });
    assert.ok(r.isError && /Could not ask for confirmation: no_access/.test(r.text));
  });
});

describe('sectionChunks', () => {
  it('keeps every character, splits no escape, and stays inside a quote', () => {
    const text = `head\n>${'a&amp;'.repeat(1500)}\n>end`;
    const parts = sectionChunks(text).map((b) => /** @type {any} */ (b).text.text);
    assert.ok(parts.length > 2 && parts.every((p) => p.length <= 3000));
    assert.ok(parts.slice(1).every((p) => p.startsWith('>')));
    assert.ok(
      parts.every((p) => !/&(?!amp;)/.test(p)),
      'no escape is cut',
    );
    assert.strictEqual(parts.join('').replace(/[>\n]/g, ''), text.replace(/[>\n]/g, ''));
    assert.ok(parts.join('').endsWith('>end'));
  });
});
