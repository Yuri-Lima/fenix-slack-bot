import { config } from '../config.js';
import {
  DEFAULT_BRANCH,
  failedJobs,
  mergeRequest,
  mergeRequestOf,
  pipelinesSince,
  pipeline as readPipeline,
} from '../integrations/gitlab.js';
import { finishedPipeline, webhookToken } from '../integrations/gitlab-webhook.js';
import { isMuted, note, saveTold, setNote, toldPipeline } from '../utils/gitlab-notify-store.js';
import { isOffWork, isTokenUser, managerOf, slackMember } from '../utils/gitlab-people.js';
import { errorText } from '../utils/helpers.js';
import { track } from '../utils/in-flight.js';
import { displayName, dmOwners, escapeSlack } from '../utils/slack.js';
import { slackDirectory } from '../utils/slack-directory.js';
import { DAY_MS } from '../utils/time.js';
import { recordUsage, ruleBasedRun } from '../utils/usage-store.js';
import { pipelineMessage, tooManyMessage } from '../views/gitlab-notify-builder.js';

// The one way Fenix tells people how GitLab pipelines ended, by rules and without a model. A failure: a merge request's
// to its author, one on the default branch to the channel and the author of what was merged, a scheduled one to the
// channel. One that passed, once all of it finished: to the author alone. A
// webhook delivery only says which pipeline changed; what happened is read from GitLab, so it does not matter in which
// order deliveries come, or how often. Every LOOK_MS Fenix also reads what changed since it last looked, which finds
// what no delivery brought (GitLab does not send one again), and tells the owners when deliveries stop coming.

const LOOK_MS = 10 * 60_000;
const FIRST_LOOK_MS = 30_000;
/** Each look reaches back this far before the last one, since GitLab's clock is not Fenix's. */
const OVERLAP_MS = 2 * 60_000;
/** A failure older than this is no news any more. */
const MAX_LOOK_BACK_MS = DAY_MS;
/** How long a delivery may take before its pipeline counts as not delivered. */
const DELIVERY_MS = 2 * 60_000;
/** Pipelines without a delivery before the owners hear of it: one can be lost while Fenix restarts. */
const SILENT_AFTER = 2;
/** Messages the channel gets in CHANNEL_WINDOW_MS before one message stands for the rest. */
const CHANNEL_MAX = 6;
const CHANNEL_WINDOW_MS = 10 * 60_000;

/** How a pipeline on the default branch starts when it is not scheduled; child pipelines are part of their parent. */
const MAIN_SOURCES = new Set(['push', 'web', 'api', 'trigger']);

/**
 * What a pipeline is to the people Fenix tells; null for one nobody is told about: a branch without a merge request,
 * and `external`, which only carries another CI's statuses.
 * @param {{ source: string, ref: string }} pipeline
 * @returns {import('../views/gitlab-notify-builder.js').PipelineKind | null}
 */
export function pipelineKind({ source, ref }) {
  if (source === 'merge_request_event') return 'merge-request';
  if (source === 'schedule') return 'scheduled';
  return ref === DEFAULT_BRANCH && MAIN_SOURCES.has(source) ? 'main' : null;
}

/** @param {string} ref - `refs/merge-requests/<iid>/head`, or `/merge` for a merged result */
const mergeRequestIid = (ref) => Number(/^refs\/merge-requests\/(\d+)\//.exec(ref)?.[1]);

/**
 * Where a message goes: 'channel' or a person's Slack user ID, the conversation, and the GitLab user it is about when
 * the person is their manager.
 * @typedef {{ to: string, channel: string, about?: string }} Target
 */

/**
 * Who hears about a pipeline: the channel, and the author's GitLab user name.
 * @typedef {{ channel: boolean, author: string | null }} Audience
 */

/**
 * @param {{ client: import('@slack/web-api').WebClient, logger: { info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void } }} deps
 */
export function createGitlabNotifier({ client, logger }) {
  const { mode, channel } = config.gitlab.notify;
  const directory = slackDirectory(client);
  /** When the channel's last messages were posted (epoch ms), and when it was last told there are too many. */
  let posted = /** @type {number[]} */ ([]);
  let tooManyAt = 0;

  /**
   * Tell the owners something about the notifications themselves; only logged while Fenix sends nothing.
   * @param {string} text
   */
  async function tellOwners(text) {
    logger.warn(`GitLab: ${text}`);
    if (mode !== 'listen') await dmOwners(client, { text: `:warning: ${text}` });
  }

  /**
   * Where to tell the Slack person for a GitLab user, or their manager when they are not in Slack; null when there is
   * nobody, or that person is off work or turned it off.
   * @param {string} username
   * @returns {Promise<Target | null>}
   */
  async function personToTell(username) {
    const own = await slackMember(directory, username);
    const member = own ?? (await managerOf(directory, username));
    if (!member) {
      const told = `unknown:${username}`;
      if (!note(told)) {
        if (mode !== 'listen') setNote(told, new Date().toISOString());
        await tellOwners(
          `I do not know who the GitLab user \`${escapeSlack(username)}\` is in Slack, so nobody is told about their ` +
            'pipelines. Add them to `gitlab.people` in the config, or their manager to `gitlab.managers`.',
        );
      }
      return null;
    }
    if (isMuted(member.id) || isOffWork(member) || (!own && isMuted(member.id, username))) return null;
    return { to: member.id, channel: member.id, ...(!own && { about: username }) };
  }

  /** Whether the channel may get one more message now; when not, it is told once that there are too many. */
  async function channelHasRoom(/** @type {string} */ to, /** @type {string} */ pipelineUrl) {
    const now = Date.now();
    posted = posted.filter((at) => now - at < CHANNEL_WINDOW_MS);
    if (posted.length < CHANNEL_MAX) {
      posted.push(now);
      return true;
    }
    if (now - tooManyAt >= CHANNEL_WINDOW_MS) {
      tooManyAt = now;
      await client.chat.postMessage({ channel: to, ...tooManyMessage(pipelineUrl), unfurl_links: false });
    }
    return false;
  }

  /**
   * The channel or person a message is for, by name, as an owner's preview says it.
   * @param {string} to - 'channel' or a Slack user ID
   */
  async function nameOf(to) {
    if (to === 'channel' && !channel) return 'the channel, once one is set';
    if (to === 'channel') return `#${(await directory.channels()).find((c) => c.id === channel)?.name ?? channel}`;
    return displayName((await directory.members()).find((m) => m.id === to)) ?? to;
  }

  /**
   * Post the message, or edit the one posted before. A refusal by Slack is final and logged; anything else throws, so
   * the next look tries again.
   * @param {import('../views/gitlab-notify-builder.js').PipelineNews} news
   * @param {Target} target
   * @param {import('../utils/gitlab-notify-store.js').ToldMessage | undefined} before
   * @returns {Promise<import('../utils/gitlab-notify-store.js').ToldMessage>}
   */
  async function tell(news, target, before) {
    const { to, about } = target;
    const forAuthor = to !== 'channel' && !about;
    const message = pipelineMessage(news, {
      forAuthor,
      about,
      ...(mode === 'owner' && { previewFor: await nameOf(to) }),
    });
    try {
      if (before) {
        if (before.ts) await client.chat.update({ channel: before.channel, ts: before.ts, ...message });
        return before;
      }
      if (to === 'channel' && !(await channelHasRoom(target.channel, news.pipeline.web_url)))
        return { ...target, ts: null };
      const sent = await client.chat.postMessage({ channel: target.channel, ...message, unfurl_links: false });
      return { ...target, channel: sent.channel ?? target.channel, ts: sent.ts ?? null };
    } catch (e) {
      if (!(/** @type {any} */ (e).data?.error)) throw e;
      logger.error(`GitLab pipeline ${news.pipeline.id}: Slack refused the message to ${to}: ${errorText(e)}`);
      return before ?? { ...target, ts: null };
    }
  }

  /**
   * Where the messages go: the channel and the person, or an owner's DM in their place.
   * @param {Audience} audience
   * @returns {Promise<Target[]>}
   */
  async function targetsFor(audience) {
    /** @type {Target[]} */
    const targets = [];
    // Listening and previews show what the channel would get before one is chosen
    if (audience.channel && (channel || mode !== 'on')) targets.push({ to: 'channel', channel: channel ?? '' });
    const person = audience.author ? await personToTell(audience.author) : null;
    if (person) targets.push(person);
    if (mode !== 'owner') return targets;
    const { adminDmChannel } = config;
    return adminDmChannel ? targets.map((t) => ({ ...t, channel: adminDmChannel })) : [];
  }

  /**
   * Read a pipeline from GitLab and tell whoever should hear about it, once.
   * @param {number} id
   * @returns {Promise<void>}
   */
  async function handle(id) {
    const startedAt = Date.now();
    const pipeline = await readPipeline(id);
    const kind = pipelineKind(pipeline);
    const told = toldPipeline(id);
    const passed = pipeline.status === 'success';
    if (!kind || !(passed || pipeline.status === 'failed') || (passed && told?.state === 'passed')) return;
    // One that ran on schedule and passed is no news
    if (passed && !told && kind === 'scheduled') return;

    const jobs = passed ? [] : await failedJobs(id);
    // Red without a failed job of its own: another CI reported a failed status on the commit
    if (!passed && !jobs.length && !pipeline.yaml_errors) return;
    const names = jobs.map((job) => job.name).sort();
    if (told?.state === 'failed' && !passed && told.jobs.join('\n') === names.join('\n')) return;

    const mr =
      kind === 'merge-request'
        ? await mergeRequest(mergeRequestIid(pipeline.ref))
        : kind === 'main'
          ? await mergeRequestOf(pipeline.sha, pipeline.ref)
          : null;
    const news = { kind, pipeline, jobs, mr, passed, again: passed && told?.state === 'failed' };
    if (!passed && told?.state === 'failed') {
      // Other jobs failed: the messages change, and nobody new hears of it
      for (const m of told.messages) await tell(news, m, m);
      saveTold(id, { ...told, jobs: names });
      return;
    }

    const telling = passed ? 'passing' : 'failing';
    let messages = told?.state === telling ? told.messages : [];
    if (passed && told?.state !== telling) {
      // The failure in the channel or with a manager turns green; the author gets a new message, since an edit is silent
      messages = (told?.messages ?? []).filter((m) => m.to === 'channel' || m.about);
      for (const m of messages) await tell(news, m, m);
    }

    // Still being written, closed, or already replaced by a newer commit. One may be merged before its pipeline passed
    const concerns =
      kind !== 'merge-request' ||
      !mr ||
      ((mr.state === 'opened' || (passed && mr.state === 'merged')) &&
        !mr.draft &&
        !(pipeline.ref.endsWith('/head') && mr.sha !== pipeline.sha));
    if (!concerns && !told) return;
    const author = kind === 'scheduled' ? null : (mr?.author ?? pipeline.user ?? null);
    const known = author && !(/** @type {any} */ (author).bot) && !isTokenUser(author.username);
    const targets = concerns
      ? (await targetsFor({ channel: !passed && kind !== 'merge-request', author: known ? author.username : null }))
          // A manager passes on what failed, not what is fine
          .filter((t) => !(passed && t.about))
      : [];
    logger.info(
      `GitLab pipeline ${id} (${kind}) ${pipeline.status}${passed ? '' : `: ${names.join(', ') || 'CI configuration'}`}; ` +
        `${mode === 'listen' ? 'would tell' : 'telling'} ` +
        `${targets.map((t) => (t.about ? `${t.to} for ${t.about}` : t.to)).join(', ') || 'nobody'}`,
    );
    if (mode !== 'listen') {
      for (const target of targets.filter((t) => !messages.some((m) => m.to === t.to))) {
        messages.push(await tell(news, target, undefined));
        saveTold(id, { state: telling, jobs: names, messages });
      }
    }
    saveTold(id, { state: passed ? 'passed' : 'failed', jobs: names, messages });
    recordUsage(ruleBasedRun('gitlab', kind, startedAt));
  }

  /** One pipeline at a time, so two deliveries about the same one never both tell. */
  let last = Promise.resolve();
  /** @type {Set<number>} */
  const waiting = new Set();

  /** @param {number} id @returns {Promise<void>} rejects when it could not be handled */
  function run(id) {
    waiting.add(id);
    const done = last.then(() => {
      waiting.delete(id);
      return handle(id);
    });
    last = done.catch(() => {});
    return track(done);
  }

  /**
   * Take a delivery of the webhook, whose signature was checked; the work goes on after this returns.
   * @param {any} payload
   */
  function receive(payload) {
    setNote('delivered', new Date().toISOString());
    setNote('undelivered', '[]');
    const id = finishedPipeline(payload);
    if (id === null || waiting.has(id)) return;
    run(id).catch((e) => logger.error(`GitLab pipeline ${id} not handled, trying again later: ${errorText(e)}`));
  }

  /**
   * Tell the owners, at most once a day, when pipelines change and no delivery says so.
   * @param {import('../integrations/gitlab.js').Pipeline[]} changed
   */
  async function checkDeliveries(changed) {
    if (!webhookToken()) return;
    const now = Date.now();
    const delivered = Date.parse(note('delivered') ?? '') || 0;
    const missing = changed.filter((p) => {
      const at = Date.parse(p.updated_at);
      return at > delivered + DELIVERY_MS && at < now - DELIVERY_MS;
    });
    const all = new Set([...JSON.parse(note('undelivered') ?? '[]'), ...missing.map((p) => p.id)]);
    setNote('undelivered', JSON.stringify([...all].slice(-SILENT_AFTER)));
    if (all.size < SILENT_AFTER || now - (Date.parse(note('silent') ?? '') || 0) < DAY_MS) return;
    setNote('silent', new Date(now).toISOString());
    await tellOwners(
      "GitLab's webhook does not reach me. I still find failed pipelines myself, up to 10 minutes later. Check the " +
        'webhook in GitLab and that my address answers from outside.',
    );
  }

  /** Handle every pipeline that changed since the last look. The first look ever only sets where to start. */
  async function look() {
    const startedAt = new Date();
    const before = note('looked');
    if (!before) {
      setNote('looked', startedAt.toISOString());
      return;
    }
    const since = Math.max(Date.parse(before) - OVERLAP_MS, startedAt.getTime() - MAX_LOOK_BACK_MS);
    const changed = await pipelinesSince(new Date(since));
    let handled = true;
    for (const p of changed) {
      const news = p.status === 'failed' || (p.status === 'success' && toldPipeline(p.id)?.state !== 'passed');
      if (!news || !pipelineKind(p)) continue;
      await run(p.id).catch((e) => {
        handled = false;
        logger.error(`GitLab pipeline ${p.id} not handled, trying again later: ${errorText(e)}`);
      });
    }
    if (handled) setNote('looked', startedAt.toISOString());
    await checkDeliveries(changed);
  }

  return { receive, look, settled: () => last };
}

/**
 * Start telling people about failed pipelines, unless it is off in the config.
 * @param {import('@slack/web-api').WebClient} client
 * @param {{ info: (m: string) => void, warn: (m: string) => void, error: (m: string) => void }} logger
 * @returns {ReturnType<typeof createGitlabNotifier> | null}
 */
export function startGitlabNotify(client, logger) {
  if (config.gitlab.notify.mode === 'off') return null;
  const notifier = createGitlabNotifier({ client, logger });
  const next = (/** @type {number} */ ms) =>
    setTimeout(async () => {
      await notifier.look().catch((e) => logger.error(`Looking for changed GitLab pipelines failed: ${errorText(e)}`));
      next(LOOK_MS);
    }, ms).unref();
  next(FIRST_LOOK_MS);
  return notifier;
}
