import assert from 'node:assert';
import { rmSync } from 'node:fs';
import { after, beforeEach, describe, it, mock } from 'node:test';

process.env.SLACK_USER_TOKEN = 'xoxp-owner';
const { config, resolvePath } = await import('../../config.js');
config.dataDir = `${config.dataDir}/slack-status-test`;
after(() => rmSync(resolvePath(config.dataDir), { recursive: true, force: true }));
const { createStatusTools, statusFrom } = await import('../../agent/tools/slack-status.js');
const { slackSurface } = await import('../../chat/slack.js');
const { startDueStatuses } = await import('../../jobs/slack-status.js');
const { takeAction } = await import('../../utils/pending-actions.js');
const { dropScheduled, scheduledStatuses, scheduleStatus } = await import('../../utils/slack-status.js');

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const logger = { info: mock.fn(), error: mock.fn() };
/** @type {any} */
let client;
/** What Slack answers when a status is set. @type {() => Promise<any>} */
let onSet;

beforeEach(() => {
  for (const s of scheduledStatuses()) dropScheduled(s.id);
  onSet = async () => ({ ok: true });
  client = {
    auth: {
      test: mock.fn(async () => ({ user_id: 'U0OWNER', response_metadata: { scopes: ['users.profile:write'] } })),
    },
    chat: { postMessage: mock.fn(async () => ({ ok: true })) },
    users: {
      info: mock.fn(async () => ({
        user: { profile: { status_emoji: ':santa:', status_text: 'Ho &amp; ho', status_expiration: 0 } },
      })),
      profile: { set: mock.fn(async () => onSet()) },
    },
  };
});

const deps = (userId = 'U0OWNER') =>
  /** @type {any} */ ({
    surface: slackSurface({ client, channelId: 'D1', threadTs: '1.0', messageTs: '1.0' }),
    client,
    channelId: 'D1',
    threadTs: '1.0',
    userId,
  });
/** @param {object} args @param {string} [userId] */
const change = async (args, userId) => {
  const tool = createStatusTools(deps(userId), () => true).find((t) => t.name === 'slack_status_change');
  const r = await /** @type {any} */ (tool).handler(args, {});
  return { text: r.content[0].text, isError: Boolean(r.isError) };
};
const posted = () => client.chat.postMessage.mock.calls.at(-1)?.arguments[0];
const shown = () =>
  posted()
    .blocks.map((/** @type {any} */ b) => b.text?.text ?? '')
    .join('\n');
const click = async () => {
  const { value } = posted().blocks.find((/** @type {any} */ b) => b.type === 'actions').elements[0];
  return (await /** @type {any} */ (takeAction(value, 'U0OWNER')).run()).content[0].text;
};
const sets = () => client.users.profile.set.mock.calls.map((/** @type {any} */ c) => c.arguments[0]);
/** The local time (the tests run in UTC) this many ms from now, to the minute. @param {number} ms */
const at = (ms) => new Date(Date.now() + ms).toISOString().slice(0, 16).replace('T', ' ');

describe('slack_status_change', () => {
  it('sets a status only on the click, with the time Slack ends it, and says what it replaces', async () => {
    const until = at(2 * DAY);
    const r = await change({ action: 'set', emoji: ':palm_tree:', text: 'Away <until> Monday', until });
    assert.match(r.text, /^Not done yet/);
    assert.strictEqual(sets().length, 0);
    assert.match(
      shown(),
      /now: :palm_tree: Away &lt;until&gt; Monday, until .*\nIt replaces: :santa: Ho &amp; ho, until/,
    );
    assert.match(await click(), /^Your Slack status is set/);
    assert.deepStrictEqual(sets(), [
      {
        token: 'xoxp-owner',
        profile: {
          status_text: 'Away <until> Monday',
          status_emoji: ':palm_tree:',
          status_expiration: Date.parse(`${until}Z`) / 1000,
        },
      },
    ]);
  });

  it('schedules one for later, lists it, and cancels it', async () => {
    await change({ action: 'set', emoji: ':palm_tree:', text: 'Vacation', from: at(DAY), until: at(9 * DAY) });
    assert.strictEqual(scheduledStatuses().length, 0);
    assert.match(await click(), /^Scheduled from /);
    assert.strictEqual(sets().length, 0);
    const [{ id }] = scheduledStatuses('U0OWNER');
    const [read] = createStatusTools(deps(), () => true);
    const listed = (await read.handler({}, {})).content[0].text;
    assert.match(listed, /^Now: :santa: Ho & ho, until it is changed\nScheduled:\n- /);
    assert.ok(listed.includes(id));
    await change({ action: 'cancel', id });
    assert.match(await click(), /cancelled/);
    assert.deepStrictEqual(scheduledStatuses(), []);
  });

  it('clears a status with both fields empty, as Slack wants it', async () => {
    await change({ action: 'clear' });
    await click();
    assert.deepStrictEqual(sets()[0].profile, { status_text: '', status_emoji: '', status_expiration: 0 });
  });

  it('refuses anyone whose token it is not, before asking them to confirm', async () => {
    const r = await change({ action: 'set', emoji: ':palm_tree:', text: 'Away' }, 'U0OTHER');
    assert.ok(r.isError);
    assert.match(r.text, /users\.profile:write/);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
  });
});

describe('statusFrom', () => {
  const now = new Date('2026-12-26T10:00:00Z');
  const vacation = { emoji: ':palm_tree:', text: 'Vacation' };

  it('reads a start and a last day, which counts through its end', () => {
    assert.deepStrictEqual(statusFrom({ ...vacation, from: '2026-12-27 21:00', until: '2027-01-06' }, now), {
      status: { ...vacation, until: '2027-01-07T00:00:00.000Z' },
      from: new Date('2026-12-27T21:00:00Z'),
    });
  });

  it('refuses what Slack would refuse or nobody can mean', () => {
    for (const [args, why] of /** @type {const} */ ([
      [{ ...vacation, emoji: '🌴' }, /not an emoji name/],
      [{ ...vacation, text: ' ' }, /needs/],
      [{ ...vacation, from: '2026-12-25 21:00' }, /already passed/],
      [{ ...vacation, from: 'tomorrow' }, /not a time/],
      [{ ...vacation, from: '2028-01-01' }, /a year ahead/],
      [{ ...vacation, from: '2026-12-28', until: '2026-12-27' }, /ends? before it starts/],
    ])) {
      assert.match(/** @type {any} */ (statusFrom(args, now)).error, why);
    }
  });
});

describe('startDueStatuses', () => {
  const now = new Date();
  /** @param {number} fromMs @param {number} untilMs @param {string} [userId] */
  const schedule = (fromMs, untilMs, userId = 'U0OWNER') =>
    scheduleStatus(
      userId,
      { emoji: ':palm_tree:', text: 'Vacation', until: new Date(now.getTime() + untilMs).toISOString() },
      new Date(now.getTime() + fromMs),
    );

  it('sets what is due once, tells its person, and leaves what is not due yet', async () => {
    schedule(-MINUTE, DAY);
    schedule(MINUTE, DAY);
    await startDueStatuses(client, logger, now);
    await startDueStatuses(client, logger, now);
    assert.strictEqual(sets().length, 1);
    assert.strictEqual(scheduledStatuses().length, 1);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    assert.match(posted().text, /status is set: :palm_tree: Vacation/);
  });

  it('tries again after an error that may pass, and gives up after an hour', async () => {
    onSet = async () => {
      throw Object.assign(new Error('internal_error'), { data: { error: 'internal_error' } });
    };
    schedule(-MINUTE, DAY);
    await startDueStatuses(client, logger, now);
    assert.strictEqual(scheduledStatuses().length, 1);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 0);
    await startDueStatuses(client, logger, new Date(now.getTime() + 61 * MINUTE));
    assert.deepStrictEqual(scheduledStatuses(), []);
    assert.match(posted().text, /could not set your Slack status .*Please set it/);
  });

  it('gives up at once when Slack will not take it', async () => {
    onSet = async () => {
      throw Object.assign(new Error('token_revoked'), { data: { error: 'token_revoked' } });
    };
    schedule(-MINUTE, DAY);
    await startDueStatuses(client, logger, now);
    assert.deepStrictEqual(scheduledStatuses(), []);
    assert.match(posted().text, /token_revoked/);
  });

  it('never sets one that has ended, or for someone who is no owner any more', async () => {
    schedule(-2 * DAY, -DAY);
    schedule(-MINUTE, DAY, 'U0ALLOWED');
    await startDueStatuses(client, logger, now);
    assert.strictEqual(sets().length, 0);
    assert.deepStrictEqual(scheduledStatuses(), []);
    assert.strictEqual(client.chat.postMessage.mock.callCount(), 1);
    assert.match(posted().text, /has ended since/);
  });
});
