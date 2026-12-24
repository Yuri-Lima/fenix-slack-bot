import assert from 'node:assert';
import { beforeEach, describe, it, mock } from 'node:test';

process.env.GITLAB_TOKEN = 'test-token';
process.env.GITLAB_WEBHOOK_TOKEN = `whsec_${Buffer.alloc(32, 1).toString('base64')}`;
const { config } = await import('../../config.js');
const { db } = await import('../../utils/db.js');
const { createGitlabNotifier, pipelineKind } = await import('../../utils/gitlab-notify.js');
const { note, setMuted, setNote, toldPipeline } = await import('../../utils/gitlab-notify-store.js');

const URL_BASE = 'https://gitlab.example.com/acme/platform/-';
const MINUTE = 60_000;

/** GitLab as the tests see it: what each API path answers. @type {any} */
let gitlab;
/** @type {any} */
let client;
/** @type {any} */
let logger;
/** @type {any[]} */
let members;

const pipeline = (fields = {}) => ({
  id: 7,
  sha: 'abc',
  ref: 'refs/merge-requests/3/head',
  status: 'failed',
  source: 'merge_request_event',
  updated_at: new Date(Date.now() - 5 * MINUTE).toISOString(),
  web_url: `${URL_BASE}/pipelines/7`,
  yaml_errors: null,
  user: { username: 'merger' },
  ...fields,
});
const job = (name, fields = {}) => ({
  name,
  web_url: `${URL_BASE}/jobs/1`,
  allow_failure: false,
  failure_reason: 'script_failure',
  duration: 90,
  ...fields,
});
const mergeRequest = (fields = {}) => ({
  iid: 3,
  title: 'Fix <!channel> invoices',
  state: 'opened',
  draft: false,
  sha: 'abc',
  merge_commit_sha: null,
  target_branch: 'main',
  web_url: `${URL_BASE}/merge_requests/3`,
  author: { username: 'dana.k', name: 'Dana K' },
  ...fields,
});
const member = (id, name, fields = {}) => ({ id, name, real_name: name, profile: {}, ...fields });

/** A failed pipeline on main, whose merge request Dana wrote and someone else merged. */
const onMain = () => {
  gitlab.pipeline = pipeline({ ref: 'main', source: 'push' });
  gitlab.merged = [mergeRequest({ state: 'merged', merge_commit_sha: 'abc' })];
};

beforeEach(() => {
  db().exec('DELETE FROM gitlab_pipelines; DELETE FROM gitlab_notes;');
  config.gitlab.notify = { mode: 'on', channel: 'C0CI' };
  config.gitlab.people = {};
  config.gitlab.managers = {};
  members = [member('U0DANA', 'dana.k'), member('U0MERGER', 'merger')];
  gitlab = { pipeline: pipeline(), jobs: [job('unit-tests')], mr: mergeRequest(), merged: [], list: [] };
  let ts = 0;
  client = {
    chat: {
      postMessage: mock.fn(async ({ channel }) => ({ channel: channel.replace(/^U/, 'D'), ts: `${++ts}.0` })),
      update: mock.fn(async () => ({})),
    },
    users: { list: async () => ({ members }) },
    conversations: { list: async () => ({ channels: [{ id: 'C0CI', name: 'ci-notifications' }] }) },
  };
  logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn() };
  mock.method(globalThis, 'fetch', async (/** @type {string} */ url) => {
    const path = new URL(url).pathname.replace('/api/v4/projects/acme%2Fplatform', '');
    const answer = path.endsWith('/jobs')
      ? gitlab.jobs
      : path.startsWith('/pipelines/')
        ? { ...gitlab.pipeline, id: Number(path.split('/')[2]) }
        : path === '/pipelines'
          ? gitlab.list
          : path.startsWith('/merge_requests/')
            ? gitlab.mr
            : gitlab.merged;
    if (answer instanceof Error) throw answer;
    return Response.json(answer);
  });
});

const delivery = (id = 7, status = 'failed') => ({
  object_kind: 'pipeline',
  object_attributes: { id, status, source: 'push' },
  project: { path_with_namespace: 'acme/platform' },
});
/** Deliver events and wait until they were handled. */
const deliver = async (notifier, ...events) => {
  for (const event of events) {
    notifier.receive(event);
    await notifier.settled();
  }
};
const posts = () => client.chat.postMessage.mock.calls.map((c) => c.arguments[0]);
const updates = () => client.chat.update.mock.calls.map((c) => c.arguments[0]);
const recipients = () => posts().map((p) => p.channel);
const wholeText = (message) => JSON.stringify(message.blocks);

describe('pipelineKind', () => {
  it('knows whose pipeline it is, and which ones concern nobody', () => {
    assert.strictEqual(
      pipelineKind({ source: 'merge_request_event', ref: 'refs/merge-requests/3/head' }),
      'merge-request',
    );
    assert.strictEqual(pipelineKind({ source: 'schedule', ref: 'main' }), 'scheduled');
    assert.strictEqual(pipelineKind({ source: 'push', ref: 'main' }), 'main');
    assert.strictEqual(pipelineKind({ source: 'push', ref: 'my-branch' }), null);
    assert.strictEqual(pipelineKind({ source: 'external', ref: 'main' }), null);
    assert.strictEqual(pipelineKind({ source: 'parent_pipeline', ref: 'main' }), null);
  });
});

describe('who is told', () => {
  it("tells a merge request's author, not whoever started the pipeline, and nobody else", async () => {
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.deepStrictEqual(recipients(), ['U0DANA']);
    const text = wholeText(posts()[0]);
    assert.match(text, /Your pipeline failed/);
    assert.match(text, /unit-tests>: script failure after 2 min/);
    // A title cannot notify a channel
    assert.ok(!text.includes('<!channel>'));
    assert.match(text, /&lt;!channel&gt;/);
  });

  it('tells the channel and the author of what was merged when main fails', async () => {
    onMain();
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.deepStrictEqual(recipients(), ['C0CI', 'U0DANA']);
    assert.match(wholeText(posts()[0]), /Pipeline on main failed.*by Dana K/);
    assert.ok(!wholeText(posts()[0]).includes('gitlab_mute'));
    assert.match(wholeText(posts()[1]), /after your merge request was merged/);
  });

  it('tells who pushed when main fails without a merge request', async () => {
    onMain();
    gitlab.merged = [];
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.deepStrictEqual(recipients(), ['C0CI', 'U0MERGER']);
  });

  it('tells only the channel about a scheduled pipeline', async () => {
    gitlab.pipeline = pipeline({ ref: 'main', source: 'schedule' });
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.deepStrictEqual(recipients(), ['C0CI']);
  });

  it('tells nobody when only jobs that may fail failed, or another CI reported the failure', async () => {
    gitlab.jobs = [job('flaky-e2e', { allow_failure: true })];
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    gitlab.jobs = [];
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.strictEqual(posts().length, 0);
  });

  it('says so when the CI configuration is broken', async () => {
    gitlab.jobs = [];
    gitlab.pipeline = pipeline({ yaml_errors: 'jobs:x config is invalid' });
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.match(wholeText(posts()[0]), /error in the CI configuration/);
  });

  it('leaves out drafts, closed merge requests and a commit that was replaced', async () => {
    for (const fields of [{ draft: true }, { state: 'merged' }, { sha: 'newer' }]) {
      gitlab.mr = mergeRequest(fields);
      await deliver(createGitlabNotifier({ client, logger }), delivery());
    }
    assert.strictEqual(posts().length, 0);
  });

  it('leaves out people who turned it off or are on holiday, but not people who are away', async () => {
    setMuted('U0DANA', true);
    await deliver(createGitlabNotifier({ client, logger }), delivery(1));
    setMuted('U0DANA', false);
    members = [member('U0DANA', 'dana.k', { profile: { status_emoji: ':palm_tree:', status_text: '' } })];
    client = { ...client };
    await deliver(createGitlabNotifier({ client, logger }), delivery(2));
    assert.strictEqual(posts().length, 0);
    members = [member('U0DANA', 'dana.k', { profile: { status_text: 'In a meeting' } })];
    client = { ...client };
    await deliver(createGitlabNotifier({ client, logger }), delivery(3));
    assert.deepStrictEqual(recipients(), ['U0DANA']);
  });

  it('finds people by the config first, never by display name, and tells the owners once whom it does not know', async () => {
    members = [member('U0OTHER', 'x', { real_name: 'dana.k' }), member('U0GUEST', 'dana.k', { is_restricted: true })];
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery(1), delivery(2));
    assert.deepStrictEqual(recipients(), ['U0OWNER']);
    assert.match(posts()[0].text, /dana\.k/);
    config.gitlab.people = { 'dana.k': 'U0OTHER' };
    await deliver(notifier, delivery(3));
    assert.deepStrictEqual(recipients(), ['U0OWNER', 'U0OTHER']);
  });

  it('tells the manager of someone who is not in Slack, says why, and stops when asked', async () => {
    members = [member('U0BOSS', 'boss')];
    config.gitlab.managers = { 'dana.k': 'U0BOSS' };
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery());
    assert.deepStrictEqual(recipients(), ['U0BOSS']);
    const text = wholeText(posts()[0]);
    assert.match(text, /Merge request pipeline failed.*by Dana K/);
    assert.match(text, /Dana K is not in our Slack team.*as their manager. Please let them know/);
    assert.match(text, /"off:dana\.k"/);

    // An edit still reads as one for the manager
    gitlab.jobs = [job('lint')];
    await deliver(notifier, delivery());
    assert.match(wholeText(client.chat.update.mock.calls[0].arguments[0]), /not in our Slack team/);

    // Turned off for Dana only: the manager still hears of their own
    setMuted('U0BOSS', true, 'dana.k');
    await deliver(notifier, delivery(8));
    assert.strictEqual(posts().length, 1);
    gitlab.mr = mergeRequest({ author: { username: 'boss' } });
    await deliver(notifier, delivery(9));
    assert.deepStrictEqual(recipients(), ['U0BOSS', 'U0BOSS']);
    assert.match(wholeText(posts()[1]), /Your pipeline failed/);
  });

  it('tells someone in Slack themselves, also when they have a manager', async () => {
    config.gitlab.managers = { 'dana.k': 'U0MERGER' };
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.deepStrictEqual(recipients(), ['U0DANA']);
  });

  it('tells nobody about an access token', async () => {
    gitlab.mr = mergeRequest({ author: { username: 'project_4_bot_0a1b' } });
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.strictEqual(posts().length, 0);
  });
});

describe('a pipeline that passed', () => {
  const passed = (fields = {}) => pipeline({ status: 'success', duration: 640, ...fields });

  it("tells a merge request's author once, with links to the pipeline and the merge request", async () => {
    gitlab.pipeline = passed();
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery(7, 'success'), delivery(7, 'success'));
    assert.deepStrictEqual(recipients(), ['U0DANA']);
    const text = wholeText(posts()[0]);
    assert.ok(text.includes(`*<${URL_BASE}/pipelines/7|Your pipeline passed>*`), text);
    assert.ok(text.includes(`<${URL_BASE}/merge_requests/3|!3 Fix`), text);
    assert.match(text, /All of it finished, in 11 min/);
    assert.ok(!text.includes('allowed to fail'));
    assert.match(text, /"off:"/);
  });

  it('says when jobs that are allowed to fail did not pass', async () => {
    gitlab.pipeline = passed({ detailed_status: { label: 'passed with warnings' } });
    await deliver(createGitlabNotifier({ client, logger }), delivery(7, 'success'));
    assert.match(wholeText(posts()[0]), /allowed to fail did not pass/);
  });

  it('tells nobody while it still runs or waits for a manual job', async () => {
    const notifier = createGitlabNotifier({ client, logger });
    for (const status of ['running', 'manual', 'canceled']) {
      gitlab.pipeline = passed({ status });
      await deliver(notifier, delivery(7, 'success'));
    }
    assert.strictEqual(posts().length, 0);
  });

  it('on main tells the author and not the channel, and a scheduled one tells nobody', async () => {
    onMain();
    gitlab.pipeline.status = 'success';
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery(1, 'success'));
    assert.deepStrictEqual(recipients(), ['U0DANA']);
    assert.match(wholeText(posts()[0]), /Pipeline on main passed after your merge request was merged/);
    gitlab.pipeline = passed({ ref: 'main', source: 'schedule' });
    await deliver(notifier, delivery(2, 'success'));
    assert.strictEqual(posts().length, 1);
  });

  it('also tells when the merge request was merged first, but not for a replaced commit', async () => {
    gitlab.pipeline = passed();
    gitlab.mr = mergeRequest({ state: 'merged' });
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery(1, 'success'));
    gitlab.mr = mergeRequest({ sha: 'newer' });
    await deliver(notifier, delivery(2, 'success'));
    assert.strictEqual(posts().length, 1);
  });

  it('does not tell a manager, whose message about the failure turns green', async () => {
    members = [member('U0BOSS', 'boss')];
    config.gitlab.managers = { 'dana.k': 'U0BOSS' };
    const notifier = createGitlabNotifier({ client, logger });
    gitlab.pipeline = passed();
    await deliver(notifier, delivery(1, 'success'));
    assert.strictEqual(posts().length, 0);
    gitlab.pipeline = pipeline();
    await deliver(notifier, delivery(2));
    gitlab.pipeline = passed();
    await deliver(notifier, delivery(2, 'success'));
    assert.strictEqual(posts().length, 1);
    assert.match(wholeText(updates()[0]), /passed when run again/);
  });

  it('is also found without a delivery', async () => {
    setNote('looked', new Date(Date.now() - 10 * MINUTE).toISOString());
    gitlab.pipeline = passed();
    gitlab.list = [passed()];
    const notifier = createGitlabNotifier({ client, logger });
    await notifier.look();
    await notifier.look();
    assert.deepStrictEqual(recipients(), ['U0DANA']);
  });
});

describe('telling once', () => {
  it('ignores a repeated delivery, and edits the message when other jobs fail', async () => {
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery(), delivery());
    assert.strictEqual(posts().length, 1);
    assert.strictEqual(updates().length, 0);
    gitlab.jobs = [job('lint')];
    await deliver(notifier, delivery());
    assert.deepStrictEqual([updates()[0].channel, updates()[0].ts], ['D0DANA', '1.0']);
    assert.match(wholeText(updates()[0]), /lint/);
    assert.strictEqual(posts().length, 1);
  });

  it('tells the author anew when it passes or fails again, and turns the channel message green', async () => {
    onMain();
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery());
    gitlab.pipeline.status = 'success';
    await deliver(notifier, delivery(7, 'success'), delivery(7, 'success'));
    assert.deepStrictEqual(recipients(), ['C0CI', 'U0DANA', 'U0DANA']);
    assert.match(wholeText(posts()[2]), /Pipeline on main passed when run again/);
    assert.deepStrictEqual([updates().length, updates()[0].ts], [1, '1.0']);
    assert.match(wholeText(updates()[0]), /passed when run again/);
    gitlab.pipeline.status = 'failed';
    await deliver(notifier, delivery());
    assert.deepStrictEqual(recipients().slice(3), ['C0CI', 'U0DANA']);
  });

  it('finishes an interrupted one without telling anyone twice', async () => {
    onMain();
    const post = client.chat.postMessage;
    client.chat.postMessage = mock.fn(async (message) => {
      if (message.channel === 'U0DANA') throw new Error('socket hang up');
      return post(message);
    });
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery());
    assert.strictEqual(toldPipeline(7)?.state, 'failing');
    client.chat.postMessage = post;
    await deliver(notifier, delivery());
    assert.deepStrictEqual(recipients(), ['C0CI', 'U0DANA']);
    assert.strictEqual(toldPipeline(7)?.state, 'failed');
  });

  it('does not try again what Slack refuses', async () => {
    const refused = mock.fn(async () => {
      throw Object.assign(new Error('refused'), { data: { error: 'cannot_dm_bot' } });
    });
    client.chat.postMessage = refused;
    await deliver(createGitlabNotifier({ client, logger }), delivery(), delivery());
    assert.strictEqual(refused.mock.callCount(), 1);
    assert.strictEqual(toldPipeline(7)?.state, 'failed');
  });

  it('gives the channel one message for the rest when many fail at once', async () => {
    gitlab.pipeline = pipeline({ ref: 'main', source: 'schedule' });
    await deliver(createGitlabNotifier({ client, logger }), ...Array.from({ length: 9 }, (_, i) => delivery(i + 1)));
    assert.strictEqual(posts().length, 7);
    assert.match(posts()[6].text, /Many GitLab pipelines are failing/);
    assert.match(posts()[6].text, /pipelines\?status=failed/);
  });
});

describe('modes', () => {
  it('listen decides and logs, but sends nothing, and does not tell it later', async () => {
    config.gitlab.notify.mode = 'listen';
    onMain();
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.strictEqual(posts().length, 0);
    assert.match(logger.info.mock.calls[0].arguments[0], /would tell channel, U0DANA/);
    config.gitlab.notify.mode = 'on';
    await deliver(createGitlabNotifier({ client, logger }), delivery());
    assert.strictEqual(posts().length, 0);
  });

  it('owner shows what the channel would get before one is chosen, and on then sends it nowhere', async () => {
    config.gitlab.notify = { mode: 'owner', channel: null };
    gitlab.pipeline = pipeline({ ref: 'main', source: 'schedule' });
    await deliver(createGitlabNotifier({ client, logger }), delivery(1));
    assert.deepStrictEqual(recipients(), ['D0ADMIN']);
    assert.match(wholeText(posts()[0]), /would go to the channel, once one is set/);
    config.gitlab.notify.mode = 'on';
    await deliver(createGitlabNotifier({ client, logger }), delivery(2));
    assert.strictEqual(posts().length, 1);
  });

  it('owner sends everything to the admin DM, saying who would have got it, edits included', async () => {
    config.gitlab.notify.mode = 'owner';
    onMain();
    const notifier = createGitlabNotifier({ client, logger });
    await deliver(notifier, delivery());
    assert.deepStrictEqual(recipients(), ['D0ADMIN', 'D0ADMIN']);
    assert.match(wholeText(posts()[0]), /would go to #ci-notifications/);
    assert.match(wholeText(posts()[1]), /would go to dana\.k/);
    assert.ok(!wholeText(posts()[1]).includes('gitlab_mute'));
    gitlab.pipeline = { ...gitlab.pipeline, status: 'success' };
    await deliver(notifier, delivery(7, 'success'));
    assert.match(wholeText(updates()[0]), /would go to #ci-notifications/);
    assert.match(wholeText(posts()[2]), /would go to dana\.k/);
  });
});

describe('looking for what no delivery brought', () => {
  it('starts from now, then handles what failed since', async () => {
    const notifier = createGitlabNotifier({ client, logger });
    gitlab.list = [pipeline()];
    await notifier.look();
    assert.strictEqual(posts().length, 0);
    await notifier.look();
    assert.deepStrictEqual(recipients(), ['U0DANA']);
  });

  it('looks again from the same time when GitLab or Slack failed', async () => {
    const before = new Date(Date.now() - 10 * MINUTE).toISOString();
    setNote('looked', before);
    gitlab.list = [pipeline()];
    gitlab.mr = new Error('down');
    const notifier = createGitlabNotifier({ client, logger });
    await notifier.look();
    assert.strictEqual(note('looked'), before);
    gitlab.mr = mergeRequest();
    await notifier.look();
    assert.deepStrictEqual(recipients(), ['U0DANA']);
    assert.notStrictEqual(note('looked'), before);
  });

  it('tells the owners once when pipelines change and no delivery comes, and not for a single one', async () => {
    setNote('looked', new Date(Date.now() - 10 * MINUTE).toISOString());
    const quiet = (id) => pipeline({ id, status: 'running' });
    const notifier = createGitlabNotifier({ client, logger });
    gitlab.list = [quiet(1)];
    await notifier.look();
    assert.strictEqual(posts().length, 0);
    gitlab.list = [quiet(2)];
    await notifier.look();
    await notifier.look();
    assert.deepStrictEqual(recipients(), ['U0OWNER']);
    assert.match(posts()[0].text, /webhook does not reach me/);
  });

  it('forgets a missing delivery once one arrives', async () => {
    setNote('looked', new Date(Date.now() - 10 * MINUTE).toISOString());
    const notifier = createGitlabNotifier({ client, logger });
    gitlab.list = [pipeline({ id: 1, status: 'running' })];
    await notifier.look();
    notifier.receive({ object_kind: 'merge_request' });
    gitlab.list = [pipeline({ id: 2, status: 'running' })];
    await notifier.look();
    assert.strictEqual(posts().length, 0);
  });
});
