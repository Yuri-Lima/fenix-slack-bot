import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
  attachSlackFiles,
  createIssue,
  DEFAULT_PRIORITY,
  DEFAULT_TYPE,
  enumField,
  ISSUE_CUSTOM_FIELDS,
  ISSUE_TYPES,
  issueFacts,
  issueUrl,
  normalizeIssueId,
  PRIORITIES,
  searchIssues,
  stateField,
  userField,
  validateIssueId,
  YT_PROJECT,
  ytApi,
} from '../../integrations/youtrack.js';
import { quote } from '../../listeners/views/blocks.js';
import { clip, errorText, textResult, toolError } from '../../utils/helpers.js';
import { maskSecrets } from '../../utils/mask-secrets.js';
import { escapeSlack, slackFileRef } from '../../utils/slack.js';
import { filesOf, readThread } from '../../utils/slack-context.js';
import { confirmed } from './confirmed.js';

export const searchIssuesTool = tool(
  'youtrack_search',
  'Search YouTrack issues using query syntax. ' +
    `Common queries: "project: ${YT_PROJECT} for: me #Unresolved", "project: ${YT_PROJECT} State: {In Progress}", ` +
    `"project: ${YT_PROJECT} created: {This week}", "project: ${YT_PROJECT} tag: Reminder".`,
  {
    query: z.string().describe(`YouTrack search query (e.g. "project: ${YT_PROJECT} for: me #Unresolved").`),
    limit: z.number().int().min(1).max(100).describe('Max results (default 10).').optional(),
  },
  async ({ query, limit = 10 }) => {
    try {
      const issues = await searchIssues(query, { limit, fields: 'resolved,created,updated,reporter(login,fullName)' });
      if (issues.length === 0) return textResult(`No issues found for query: ${query}`);
      const lines = issues.map((issue) => {
        const { type, state, assignee } = issueFacts(issue);
        const resolved = issue.resolved ? ' :white_check_mark:' : '';
        return `**${issue.idReadable}** ${issue.summary}${resolved}\n  _${type} | ${state} | ${assignee}_`;
      });
      return textResult(`**${issues.length} issue(s):**\n\n${lines.join('\n\n')}`);
    } catch (e) {
      return toolError('YouTrack error', e);
    }
  },
);

export const getIssueTool = tool(
  'youtrack_get_issue',
  `Get full details of a YouTrack issue by its ID (e.g. ${YT_PROJECT}-123).`,
  {
    issue_id: z.string().describe(`The issue ID (e.g. "${YT_PROJECT}-123").`),
  },
  async ({ issue_id }) => {
    try {
      /** @type {import('../../integrations/youtrack.js').YtIssue} */
      const issue = await ytApi(
        `/api/issues/${validateIssueId(issue_id)}?fields=idReadable,summary,description,resolved,created,updated,reporter(fullName),comments(author(fullName),text,created),tags(name),${ISSUE_CUSTOM_FIELDS},links(direction,linkType(name),issues(idReadable,summary))`,
      );
      const { type, state, priority, assignee } = issueFacts(issue);
      const tags = (issue.tags || []).map((t) => t.name).join(', ') || 'none';
      const desc = issue.description ? clip(maskSecrets(issue.description), 1000) : 'No description';
      const comments = (issue.comments || [])
        .slice(-3)
        .map((c) => `> **${c.author?.fullName || '?'}:** ${clip(maskSecrets(c.text || ''), 200)}`);
      const links = (issue.links || []).flatMap((link) =>
        (link.issues || []).map((i) => `  ${link.linkType?.name} ${link.direction}: ${i.idReadable} ${i.summary}`),
      );

      let text =
        `**${issue.idReadable}: ${issue.summary}**\n` +
        `**Type:** ${type} | **State:** ${state} | **Priority:** ${priority}\n` +
        `**Assignee:** ${assignee} | **Tags:** ${tags}\n` +
        `**Reporter:** ${issue.reporter?.fullName || '?'}\n` +
        `**Link:** ${issueUrl(issue.idReadable)}\n\n` +
        `**Description:**\n${desc}`;
      if (links.length > 0) text += `\n\n**Links:**\n${links.join('\n')}`;
      if (comments.length > 0) text += `\n\n**Recent comments:**\n${comments.join('\n')}`;
      return textResult(text);
    } catch (e) {
      return toolError('YouTrack error', e);
    }
  },
);

/** Most files youtrack_attach_files and youtrack_create_issue copy in one call. */
const MAX_ATTACH_FILES = 10;
const MAX_SUMMARY_CHARS = 250;
const MAX_TEXT_CHARS = 8000;

/**
 * An issue of the configured project, the only one Fenix changes.
 * @param {string} id
 * @returns {string} the normalized ID
 * @throws when it is not an issue ID, or of another project
 */
function ownIssueId(id) {
  const normalized = normalizeIssueId(id);
  if (!normalized.startsWith(`${YT_PROJECT}-`)) throw new Error(`Fenix only changes issues of project ${YT_PROJECT}`);
  return normalized;
}

/**
 * @typedef {import('./confirmed.js').ConfirmDeps & { userName: string }} WriteDeps
 */

/** @typedef {import('../../utils/slack.js').SlackFileRef} SlackFileRef */

/**
 * The files people shared in the thread (not Fenix's or other apps' posts), oldest first, each once.
 * @param {WriteDeps} deps
 * @param {string[]} [names] - only these, as shown in Slack
 * @returns {Promise<{ files: SlackFileRef[], notes: string[] } | { error: string }>} notes: what is left out
 */
async function threadFiles(deps, names) {
  if (deps.surface.platform !== 'slack') return { error: 'Files can only be attached from a Slack thread.' };
  /** @type {Map<string | undefined, SlackFileRef>} */
  const shared = new Map();
  for (const m of await readThread(deps.client, deps.channelId, deps.threadTs)) {
    if (m.bot) continue;
    for (const f of filesOf(m)) {
      const ref = slackFileRef(f);
      if (ref.url && !shared.has(f.id)) shared.set(f.id, ref);
    }
  }
  if (!shared.size) return { error: 'Nobody shared a file in this thread, so there is nothing to attach.' };
  const all = [...shared.values()];
  const wanted = names?.length ? all.filter((f) => names.includes(f.name)) : all;
  const missing = (names || []).filter((n) => !all.some((f) => f.name === n));
  if (!wanted.length) {
    return { error: `None of those files is in this thread. Files here: ${all.map((f) => f.name).join(', ')}.` };
  }
  const notes = [
    wanted.length > MAX_ATTACH_FILES ? `Only the first ${MAX_ATTACH_FILES} files are attached.` : '',
    missing.length ? `Not in this thread: ${missing.join(', ')}.` : '',
  ];
  return { files: wanted.slice(0, MAX_ATTACH_FILES), notes: notes.filter(Boolean) };
}

/**
 * Copy files to an issue; the outcome in a sentence.
 * @param {WriteDeps} deps
 * @param {string} issueId
 * @param {SlackFileRef[]} files
 * @returns {Promise<{ text: string, ok: boolean, attached: string[] }>}
 */
async function attachFiles(deps, issueId, files) {
  const { attached, skipped } = await attachSlackFiles(/** @type {string} */ (deps.client.token), issueId, files);
  const text = attached.length
    ? `Attached to ${issueId}: ${attached.join(', ')}.`
    : `Nothing was attached to ${issueId}.`;
  return {
    text: skipped.length ? `${text} Not attached: ${skipped.join('; ')}.` : text,
    ok: attached.length > 0,
    attached,
  };
}

/** A value in a confirmation, literal and on one line. @param {string} text */
const literal = (text) => escapeSlack(text.replace(/\s+/g, ' '));
/** A longer text in a confirmation, literal and whole, as a quote. @param {string} text */
const quoted = (text) => quote(escapeSlack(text));

/** Files as a confirmation names them. @param {{ files: SlackFileRef[], notes: string[] }} found */
const filesText = ({ files, notes }) =>
  [files.map((f) => literal(f.name)).join(', '), ...notes.map((n) => `_${literal(n)}_`)].join('\n');

/**
 * The tools that change YouTrack, for one run of the agent: each change is made when the person the agent works for
 * confirms it, only in the configured project, and says who asked for it.
 * @param {WriteDeps} deps
 * @param {(userId: string) => boolean} may
 * @returns {import('./confirmed.js').AgentTool[]}
 */
export function createYouTrackWriteTools(deps, may) {
  const askedBy = `Asked for by ${deps.userName} in Slack, written by Fenix.`;

  const createTool = tool(
    'youtrack_create_issue',
    `Create a new YouTrack issue in project ${YT_PROJECT}. Set \`attach_files\` when the thread has files (screenshots, PDFs, logs) that belong to it.`,
    {
      summary: z.string().max(MAX_SUMMARY_CHARS).describe('Issue title/summary.'),
      description: z.string().max(MAX_TEXT_CHARS).describe('Issue description (Markdown supported).').optional(),
      type: z
        .string()
        .max(50)
        .describe(`Issue type: ${ISSUE_TYPES.join(', ')} (default "${DEFAULT_TYPE}").`)
        .optional(),
      priority: z
        .string()
        .max(50)
        .describe(`Priority: ${PRIORITIES.join(', ')} (default "${DEFAULT_PRIORITY}").`)
        .optional(),
      assignee: z.string().max(100).describe('Assignee login (e.g. "jane.doe"). Omit for unassigned.').optional(),
      attach_files: z.boolean().describe('Attach every file people shared in this thread.').optional(),
    },
    async (/** @type {any} */ { summary, description, type, priority, assignee, found }) => {
      try {
        const body = [description, `_${askedBy}_`].filter(Boolean).join('\n\n');
        const issue = await createIssue({ summary, description: body, type, priority, assignee });
        const created = `Issue created: **${issue.idReadable}** — ${issue.summary}\n${issueUrl(issue.idReadable)}`;
        if (!found) return textResult(created);
        // The issue exists whatever happens to its files
        const files = await attachFiles(deps, issue.idReadable, found.files).catch((e) => ({ text: errorText(e) }));
        return textResult(`${created}\n${files.text}`);
      } catch (e) {
        return toolError('YouTrack error', e);
      }
    },
  );

  const updateTool = tool(
    'youtrack_update_issue',
    'Update a YouTrack issue (change state, assignee, priority, add comment, etc.).',
    {
      issue_id: z.string().max(40).describe(`The issue ID (e.g. "${YT_PROJECT}-123").`),
      state: z.string().max(50).describe('New state (e.g. "In Progress", "Fixed", "Done").').optional(),
      assignee: z.string().max(100).describe('New assignee login.').optional(),
      priority: z
        .string()
        .max(50)
        .describe(`New priority: ${PRIORITIES.join(', ')}.`)
        .optional(),
      summary: z.string().max(MAX_SUMMARY_CHARS).describe('New summary/title.').optional(),
      comment: z.string().max(MAX_TEXT_CHARS).describe('Add a comment to the issue.').optional(),
    },
    async ({ issue_id, state, assignee, priority, summary, comment }) => {
      try {
        // ownIssueId() validates the ID, so it is safe in a path as it is
        const id = ownIssueId(issue_id);
        const customFields = [
          state && stateField(state),
          assignee && userField('Assignee', assignee),
          priority && enumField('Priority', priority),
        ].filter(Boolean);
        const changed = [summary && 'summary', state && 'state', assignee && 'assignee', priority && 'priority']
          .filter(Boolean)
          .join(', ');
        // The summary and the fields go in one request; the comment, which says who asked, is its own, sent at the
        // same time: the person's comment, or a line naming what changed
        const note = comment ? `${comment}\n\n_${askedBy}_` : `_Changed ${changed}. ${askedBy}_`;
        await Promise.all([
          changed &&
            ytApi(`/api/issues/${id}?fields=idReadable`, {
              method: 'POST',
              body: { ...(summary && { summary }), ...(customFields.length && { customFields }) },
            }),
          (comment || changed) && ytApi(`/api/issues/${id}/comments`, { method: 'POST', body: { text: note } }),
        ]);
        const updates = [
          summary && 'summary updated',
          state && `state → ${state}`,
          assignee && `assignee → ${assignee}`,
          priority && `priority → ${priority}`,
          comment && 'comment added',
        ].filter(Boolean);
        return textResult(`**${id}** updated: ${updates.join(', ')}\n${issueUrl(id)}`);
      } catch (e) {
        return toolError('YouTrack error', e);
      }
    },
  );

  const attachTool = tool(
    'youtrack_attach_files',
    'Attach files that people shared in this Slack thread (screenshots, PDFs, logs, ...) to an existing YouTrack ' +
      'issue. Slack copies them straight to YouTrack; you never handle the bytes. Leave out `files` to attach all of ' +
      'them. For a new issue, use `attach_files` of youtrack_create_issue instead.',
    {
      issue_id: z.string().max(40).describe(`The issue, e.g. "${YT_PROJECT}-1234".`),
      files: z
        .array(z.string().max(300))
        .max(MAX_ATTACH_FILES)
        .optional()
        .describe('Names of the files to attach, as shown in Slack (default: every file people shared in the thread).'),
    },
    async (/** @type {any} */ { issue_id, found }) => {
      try {
        const id = ownIssueId(issue_id);
        const done = await attachFiles(deps, id, found.files);
        if (done.attached.length) {
          const text = `_Attached from Slack: ${done.attached.join(', ')}. ${askedBy}_`;
          await ytApi(`/api/issues/${id}/comments`, { method: 'POST', body: { text } });
        }
        return textResult(done.text, !done.ok);
      } catch (e) {
        return toolError('Could not attach the files', e);
      }
    },
  );

  return [
    confirmed(
      createTool,
      async (args) => {
        const { summary, description, type = DEFAULT_TYPE, priority = DEFAULT_PRIORITY, assignee, attach_files } = args;
        const found = attach_files ? await threadFiles(deps) : null;
        if (found && 'error' in found) return found;
        const what = [
          `*Create a YouTrack ticket in ${YT_PROJECT}*: ${literal(summary)}`,
          `Type ${literal(type)} · Priority ${literal(priority)} · ${assignee ? `Assignee ${literal(assignee)}` : 'Unassigned'}`,
          description ? quoted(description) : '',
          `_${literal(askedBy)}_`,
          found ? `With ${filesText(found)}` : '',
        ];
        return { what: what.filter(Boolean).join('\n'), args: { ...args, found } };
      },
      deps,
      may,
    ),
    confirmed(
      updateTool,
      async ({ issue_id, state, assignee, priority, summary, comment }) => {
        const id = ownIssueId(issue_id);
        const changes = [
          summary && `Title → ${literal(summary)}`,
          state && `State → ${literal(state)}`,
          assignee && `Assignee → ${literal(assignee)}`,
          priority && `Priority → ${literal(priority)}`,
          comment && `New comment:\n${quoted(`${comment}\n\n${askedBy}`)}`,
        ].filter(Boolean);
        if (!changes.length)
          return { error: 'Nothing to update: give a state, assignee, priority, summary or comment.' };
        const signed = comment ? '' : `\n_A comment says what changed: ${literal(askedBy)}_`;
        return { what: `*Change <${issueUrl(id)}|${id}>*\n${changes.join('\n')}${signed}` };
      },
      deps,
      may,
    ),
    confirmed(
      attachTool,
      async (args) => {
        const id = ownIssueId(args.issue_id);
        const found = await threadFiles(deps, args.files);
        if ('error' in found) return found;
        const what = `*Attach to <${issueUrl(id)}|${id}>*: ${filesText(found)}\n_A comment says who asked: ${literal(askedBy)}_`;
        return { what, args: { ...args, found } };
      },
      deps,
      may,
    ),
  ];
}

/** Open issues youtrack_my_issues lists. */
const MY_ISSUES_LIMIT = 15;

export const myIssuesTool = tool(
  'youtrack_my_issues',
  'Get the current user\'s open issues. Quick shortcut for "what am I working on?".',
  {
    assignee: z
      .string()
      .regex(/^[\w.@-]{1,100}$/)
      .describe('Assignee login to check (e.g. "jane.doe"). Defaults to searching all.')
      .optional(),
    state: z
      .string()
      .regex(/^[\p{L}\p{N} _-]{1,50}$/u)
      .describe('Filter by state (e.g. "In Progress", "Open"). Default: all unresolved.')
      .optional(),
  },
  async ({ assignee, state }) => {
    try {
      const query = [
        `project: ${YT_PROJECT} #Unresolved`,
        assignee && `for: ${assignee}`,
        state && `State: {${state}}`,
        'sort by: updated desc',
      ]
        .filter(Boolean)
        .join(' ');
      const issues = await searchIssues(query, { limit: MY_ISSUES_LIMIT });
      if (issues.length === 0) return textResult('No open issues found.');
      const lines = issues.map((issue) => {
        const { type, state: issueState } = issueFacts(issue);
        return `\`${issue.idReadable}\` ${issue.summary} — _${type} | ${issueState}_`;
      });
      return textResult(`**${issues.length} open issue(s):**\n\n${lines.join('\n')}`);
    } catch (e) {
      return toolError('YouTrack error', e);
    }
  },
);
