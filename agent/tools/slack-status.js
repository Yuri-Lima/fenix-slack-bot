import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { END_FORMS, isActive, parseEnd } from '../../utils/expiry.js';
import { textResult, toolError } from '../../utils/helpers.js';
import { escapeSlack } from '../../utils/slack.js';
import {
  canChangeStatus,
  currentStatus,
  dropScheduled,
  MAX_STATUS_CHARS,
  NO_STATUS_TOKEN,
  scheduledStatuses,
  scheduleStatus,
  setStatus,
  statusLabel,
} from '../../utils/slack-status.js';
import { DAY_MS, isDay, parseLocalTime, timeLabel } from '../../utils/time.js';
import { confirmed } from './confirmed.js';

// An owner's own Slack status for the agent: read it, set it now or later, clear it. Every change waits for their
// Confirm click, and only the person whose user token Fenix has can use it (utils/slack-status.js).

/** An emoji as Slack names it, with a skin tone if any. */
const EMOJI = /^:[a-z0-9_+'-]+:(:skin-tone-[2-6]:)?$/;
/** Furthest ahead a status may start. */
const MAX_AHEAD_MS = 366 * DAY_MS;

/** @param {import('../../utils/slack-status.js').ScheduledStatus} s */
const scheduledLabel = (s) => `from ${timeLabel(new Date(s.from))}: ${statusLabel(s)}`;

/**
 * The status to set and when, from what the agent passes.
 * @param {{ emoji?: string, text?: string, from?: string, until?: string }} args
 * @param {Date} [now]
 * @returns {{ status: import('../../utils/slack-status.js').SlackStatus, from: Date | null } | { error: string }}
 */
export function statusFrom({ emoji, text, from, until }, now = new Date()) {
  if (!text?.trim() || !emoji) return { error: 'A status needs `emoji` and `text`.' };
  if (!EMOJI.test(emoji)) return { error: `"${emoji}" is not an emoji name such as :palm_tree:.` };
  let start = null;
  if (from) {
    const sec = parseLocalTime(isDay(from) ? `${from} 00:00` : from);
    if (sec === null) return { error: `"${from}" is not a time like "2026-12-27 21:00" or a day like "2026-12-28".` };
    start = new Date(sec * 1000);
    if (start <= now) return { error: `${timeLabel(start)} has already passed. Leave \`from\` out to set it now.` };
    if (start.getTime() - now.getTime() > MAX_AHEAD_MS) return { error: 'That is more than a year ahead.' };
  }
  const end = until ? parseEnd(until, now) : null;
  if (end && 'error' in end) return end;
  if (start && end && end.until <= start) return { error: 'It would end before it starts.' };
  return { status: { emoji, text: text.trim(), until: end ? end.until.toISOString() : null }, from: start };
}

/**
 * The status tools of one agent run, for the person it works for.
 * @param {import('./confirmed.js').ConfirmDeps} deps
 * @param {(userId: string) => boolean} may
 * @returns {import('./confirmed.js').AgentTool[]}
 */
export function createStatusTools(deps, may) {
  const { client, userId } = deps;

  const read = tool(
    'slack_status',
    "The person's own Slack status now, and the ones Fenix will set for them later, with their IDs.",
    {},
    async () => {
      try {
        const now = await currentStatus(client, userId);
        const later = scheduledStatuses(userId).map((s) => `- ${s.id}, ${scheduledLabel(s)}`);
        return textResult(
          [
            now ? `Now: ${statusLabel(now)}` : 'No status is set now.',
            later.length ? `Scheduled:\n${later.join('\n')}` : 'None is scheduled.',
            (await canChangeStatus(client, userId)) ? '' : NO_STATUS_TOKEN,
          ]
            .filter(Boolean)
            .join('\n'),
        );
      } catch (e) {
        return toolError('Could not read the Slack status', e);
      }
    },
  );

  const change = tool(
    'slack_status_change',
    "Change the person's own Slack status: `set` one now or, with `from`, later (Fenix sets it then), `clear` the one " +
      'they have now, or `cancel` a scheduled one. Slack takes a status away by itself at `until`.',
    {
      action: z.enum(['set', 'clear', 'cancel']),
      emoji: z.string().max(60).optional().describe('set only: its Slack name, e.g. :palm_tree: for a vacation'),
      text: z
        .string()
        .max(MAX_STATUS_CHARS)
        .optional()
        .describe('set only: what the team reads, in English unless they give the words or ask for another language'),
      from: z
        .string()
        .max(40)
        .optional()
        .describe('set only: when it starts, "2026-12-27 21:00" or a day "2026-12-28"; leave out for now'),
      until: z
        .string()
        .max(40)
        .optional()
        .describe(
          `set only: when it ends: ${END_FORMS}. A duration counts from now. Leave out only when it has no end`,
        ),
      id: z.string().max(40).optional().describe('cancel only: the ID slack_status gives'),
    },
    // With the arguments describe() resolved: exactly what the person was shown
    async (/** @type {any} */ { action, status, from, id }) => {
      try {
        if (action === 'clear') {
          await setStatus(client, userId, null);
          return textResult('Your Slack status is cleared.');
        }
        if (action === 'cancel')
          return dropScheduled(id) ? textResult('The scheduled status is cancelled.') : textResult('It is gone.', true);
        if (!isActive(status)) return textResult('That status has already ended.', true);
        if (from && new Date(from) > new Date()) {
          return scheduleStatus(userId, status, new Date(from))
            ? textResult(`Scheduled from ${timeLabel(new Date(from))}: ${statusLabel(status)}.`)
            : textResult('Too many statuses are scheduled already; cancel one first.', true);
        }
        await setStatus(client, userId, status);
        return textResult(`Your Slack status is set: ${statusLabel(status)}.`);
      } catch (e) {
        return toolError('Could not change the Slack status', e);
      }
    },
  );

  return [
    read,
    confirmed(
      change,
      async (args) => {
        const { action, id } = args;
        if (action === 'cancel') {
          const found = scheduledStatuses(userId).find((s) => s.id === id);
          if (!found) return { error: 'No scheduled status has that ID; slack_status lists them.' };
          return { what: `*Cancel your scheduled Slack status* ${escapeSlack(scheduledLabel(found))}` };
        }
        if (!(await canChangeStatus(client, userId))) return { error: NO_STATUS_TOKEN };
        const now = await currentStatus(client, userId);
        if (action === 'clear') {
          if (!now) return { error: 'No status is set now.' };
          return { what: `*Clear your Slack status* ${escapeSlack(statusLabel(now))}` };
        }
        const wanted = statusFrom(args);
        if ('error' in wanted) return wanted;
        const { status, from } = wanted;
        const label = escapeSlack(statusLabel(status));
        const what = from
          ? `*Set your Slack status* on ${timeLabel(from)}: ${label}`
          : `*Set your Slack status* now: ${label}${now ? `\nIt replaces: ${escapeSlack(statusLabel(now))}` : ''}`;
        return { what, args: { action, status, from: from?.toISOString() ?? null } };
      },
      deps,
      may,
    ),
  ];
}
