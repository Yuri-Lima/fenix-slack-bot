import { andMore, clip, formatDuration } from '../../utils/helpers.js';
import { maskTokens } from '../../utils/mask-secrets.js';
import { escapeSlack } from '../../utils/slack.js';
import { context, section } from './blocks.js';

// The messages about GitLab pipelines (utils/gitlab-notify.js): what failed or passed, for whom, with links to the
// pipeline and the merge request. Titles, names
// and job names are other people's text: shown literally and without secrets. Never log text or variables.

export const GITLAB_MUTE_ACTION = 'gitlab_mute';
const MAX_JOBS = 5;
const MAX_TITLE_CHARS = 120;
/** GitLab's word for a pipeline that passed although jobs that are allowed to fail did not. */
const WITH_WARNINGS = 'passed with warnings';

/**
 * Which pipeline a message is about: a merge request's, a scheduled one, or one on the default branch.
 * @typedef {'merge-request' | 'scheduled' | 'main'} PipelineKind
 */

/**
 * @typedef {Object} PipelineNews
 * @property {PipelineKind} kind
 * @property {import('../../integrations/gitlab.js').Pipeline} pipeline
 * @property {import('../../integrations/gitlab.js').Job[]} jobs - those that failed
 * @property {import('../../integrations/gitlab.js').MergeRequest | null} mr
 * @property {boolean} passed - all of it finished and passed; otherwise it failed
 * @property {boolean} again - it had failed before it passed
 */

/** @param {string} text */
const literal = (text) => escapeSlack(maskTokens(clip(text, MAX_TITLE_CHARS)));

/** @param {string} url @param {string} label */
const link = (url, label) => `<${url}|${literal(label)}>`;

/** @param {string | null} reason - GitLab's failure_reason, e.g. `script_failure` */
const reasonText = (reason) =>
  reason === 'job_execution_timeout' ? 'timed out' : (reason ?? 'unknown reason').replaceAll('_', ' ');

/** @param {import('../../integrations/gitlab.js').Job} job */
const jobLine = (job) =>
  `• ${link(job.web_url, job.name)}: ${literal(reasonText(job.failure_reason))}` +
  `${job.duration ? ` after ${formatDuration(job.duration)}` : ''}`;

/**
 * @param {PipelineNews} news
 * @param {boolean} forAuthor
 */
function headline({ kind, pipeline, mr, passed, again }, forAuthor) {
  const result = passed ? `passed${again ? ' when run again' : ''}` : 'failed';
  if (kind === 'scheduled') return `Scheduled pipeline ${result}`;
  if (kind === 'merge-request') return `${forAuthor ? 'Your' : 'Merge request'} pipeline ${result}`;
  const why = forAuthor && !again ? ` after ${mr ? 'your merge request was merged' : 'your push'}` : '';
  return `Pipeline on ${pipeline.ref} ${result}${why}`;
}

/**
 * The message about a pipeline.
 * @param {PipelineNews} news
 * @param {{ forAuthor: boolean, about?: string, previewFor?: string }} audience - about: the GitLab user whose manager
 *   gets it in their place; previewFor: who would have got it, in an owner's preview
 * @returns {{ text: string, blocks: import('@slack/types').KnownBlock[] }}
 */
export function pipelineMessage(news, { forAuthor, about, previewFor }) {
  const { pipeline, jobs, mr, passed } = news;
  const title = headline(news, forAuthor);
  const lines = [`${passed ? ':large_green_circle:' : ':red_circle:'} *${link(pipeline.web_url, title)}*`];
  if (mr) lines.push(`${link(mr.web_url, `!${mr.iid} ${mr.title}`)}${forAuthor ? '' : ` by ${authorName(mr)}`}`);
  else if (!forAuthor && news.kind === 'main' && pipeline.user)
    lines.push(`Pushed by ${literal(pipeline.user.username)}`);
  if (passed) {
    if (pipeline.duration) lines.push(`All of it finished, in ${formatDuration(pipeline.duration)}.`);
    if (pipeline.detailed_status?.label === WITH_WARNINGS)
      lines.push('Some jobs that are allowed to fail did not pass.');
  } else {
    lines.push(...jobs.slice(0, MAX_JOBS).map(jobLine));
    const more = andMore(jobs.length, MAX_JOBS, '');
    if (more) lines.push(more);
    if (!jobs.length) lines.push('GitLab could not start it: there is an error in the CI configuration.');
  }
  if (about && !passed) {
    const name = mr ? authorName(mr) : literal(pipeline.user?.name ?? about);
    lines.push(
      `\n*${name} is not in our Slack team*, so I am telling you as their manager. Please let them know. ` +
        'If I should not send you these, use the button and I will stop linking you to them.',
    );
  }
  const links = [link(pipeline.web_url, `Open pipeline #${pipeline.id}`)];
  if (mr) links.push(link(mr.web_url, `Open merge request !${mr.iid}`));
  /** @type {import('@slack/types').KnownBlock[]} */
  const blocks = [section(lines.join('\n')), context(links.join('  ·  '))];
  if (previewFor) blocks.unshift(context(`:eyes: Preview. This would go to ${literal(previewFor)}.`));
  else if (forAuthor || (about && !passed)) blocks.push(muteButton(true, about));
  return { text: `${literal(title)}: ${mr ? `!${mr.iid} ${literal(mr.title)}` : `#${pipeline.id}`}`, blocks };
}

/** @param {import('../../integrations/gitlab.js').MergeRequest} mr */
const authorName = (mr) => literal(mr.author.name ?? mr.author.username);

/**
 * @param {boolean} mute - what a click does
 * @param {string} [about] - only for messages about this GitLab user, whose manager gets them
 * @returns {import('@slack/types').KnownBlock}
 */
const muteButton = (mute, about = '') => ({
  type: 'actions',
  elements: [
    {
      type: 'button',
      action_id: GITLAB_MUTE_ACTION,
      value: `${mute ? 'off' : 'on'}:${about}`,
      text: { type: 'plain_text', text: mute ? 'Stop these messages' : 'Turn on again' },
    },
  ],
});

/**
 * What a click on the button asks for.
 * @param {string} value
 * @returns {{ muted: boolean, about: string }}
 */
export function readMute(value) {
  const [state, about = ''] = value.split(':');
  return { muted: state === 'off', about };
}

/**
 * The answer to the button that turns the messages off or on.
 * @param {boolean} muted
 * @param {string} about - the GitLab user they are about, for a manager; '' for one's own
 */
export function muteAnswer(muted, about) {
  const what = `GitLab pipelines${about && ` of ${literal(about)}`}`;
  const text = muted
    ? `:no_bell: I will not message you about ${what} any more.`
    : `:bell: I will message you about ${what} again.`;
  return { text, blocks: [section(text), muteButton(!muted, about)] };
}

/**
 * One message in place of many, when more pipelines fail than the channel should hear one by one.
 * @param {string} pipelineUrl - any pipeline of the project
 */
export const tooManyMessage = (pipelineUrl) => ({
  text:
    ':rotating_light: Many GitLab pipelines are failing at the moment, so I stop listing each one for a while. ' +
    `${link(pipelineUrl.replace(/\/\d+$/, '?status=failed'), 'See all failed pipelines')}`,
});
