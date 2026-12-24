import { andMore, clip, formatDuration } from '../../utils/helpers.js';
import { maskTokens } from '../../utils/mask-secrets.js';
import { escapeSlack } from '../../utils/slack.js';
import { context, section } from './blocks.js';

// The messages about GitLab pipelines (utils/gitlab-notify.js): what failed, for whom, and where to look. Titles, names
// and job names are other people's text: shown literally and without secrets. Never log text or variables.

export const GITLAB_MUTE_ACTION = 'gitlab_mute';
const MAX_JOBS = 5;
const MAX_TITLE_CHARS = 120;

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
 * @property {boolean} passed - it failed before, and passed when it was run again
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
function headline({ kind, pipeline, mr, passed }, forAuthor) {
  const branch = literal(pipeline.ref);
  if (kind === 'scheduled') return passed ? 'Scheduled pipeline passed when run again' : 'Scheduled pipeline failed';
  if (kind === 'merge-request') return passed ? 'Your pipeline passed when run again' : 'Your pipeline failed';
  if (passed) return `Pipeline on ${branch} passed when run again`;
  if (!forAuthor) return `Pipeline on ${branch} failed`;
  return `Pipeline on ${branch} failed after ${mr ? 'your merge request was merged' : 'your push'}`;
}

/**
 * The message about a pipeline.
 * @param {PipelineNews} news
 * @param {{ forAuthor: boolean, previewFor?: string }} audience - previewFor: who would have got it, in an owner's
 *   preview
 * @returns {{ text: string, blocks: import('@slack/types').KnownBlock[] }}
 */
export function pipelineMessage(news, { forAuthor, previewFor }) {
  const { pipeline, jobs, mr, passed } = news;
  const title = headline(news, forAuthor);
  const lines = [`${passed ? ':large_green_circle:' : ':red_circle:'} *${title}*`];
  if (mr) lines.push(`${link(mr.web_url, `!${mr.iid} ${mr.title}`)}${forAuthor ? '' : ` by ${authorName(mr)}`}`);
  else if (!forAuthor && news.kind === 'main' && pipeline.user)
    lines.push(`Pushed by ${literal(pipeline.user.username)}`);
  if (!passed) {
    lines.push(...jobs.slice(0, MAX_JOBS).map(jobLine));
    const more = andMore(jobs.length, MAX_JOBS, '');
    if (more) lines.push(more);
    if (!jobs.length) lines.push('GitLab could not start it: there is an error in the CI configuration.');
  }
  /** @type {import('@slack/types').KnownBlock[]} */
  const blocks = [section(lines.join('\n')), context(link(pipeline.web_url, `Open pipeline #${pipeline.id}`))];
  if (previewFor) blocks.unshift(context(`:eyes: Preview. This would go to ${literal(previewFor)}.`));
  else if (forAuthor && !passed) blocks.push(muteButton('Stop these messages', true));
  return { text: `${title}: ${mr ? `!${mr.iid} ${literal(mr.title)}` : `#${pipeline.id}`}`, blocks };
}

/** @param {import('../../integrations/gitlab.js').MergeRequest} mr */
const authorName = (mr) => literal(mr.author.name ?? mr.author.username);

/**
 * @param {string} label
 * @param {boolean} mute - what a click does
 * @returns {import('@slack/types').KnownBlock}
 */
const muteButton = (label, mute) => ({
  type: 'actions',
  elements: [
    {
      type: 'button',
      action_id: GITLAB_MUTE_ACTION,
      value: mute ? 'off' : 'on',
      text: { type: 'plain_text', text: label },
    },
  ],
});

/**
 * The answer to the button that turns the messages off or on.
 * @param {boolean} muted
 */
export function muteAnswer(muted) {
  const text = muted
    ? ':no_bell: I will not message you about failed GitLab pipelines any more.'
    : ':bell: I will message you about failed GitLab pipelines again.';
  return { text, blocks: [section(text), muteButton(muted ? 'Turn on again' : 'Stop these messages', !muted)] };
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
