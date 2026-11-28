import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import {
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
import { clip, textResult, toolError } from '../../utils/helpers.js';

export const searchIssuesTool = tool(
  'youtrack_search',
  'Search YouTrack issues using query syntax. ' +
    `Common queries: "project: ${YT_PROJECT} for: me #Unresolved", "project: ${YT_PROJECT} State: {In Progress}", ` +
    `"project: ${YT_PROJECT} created: {This week}", "project: ${YT_PROJECT} tag: Reminder".`,
  {
    query: z.string().describe(`YouTrack search query (e.g. "project: ${YT_PROJECT} for: me #Unresolved").`),
    limit: z.number().describe('Max results (default 10).').optional(),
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
      const desc = issue.description ? clip(issue.description, 1000) : 'No description';
      const comments = (issue.comments || [])
        .slice(-3)
        .map((c) => `> **${c.author?.fullName || '?'}:** ${clip(c.text || '', 200)}`);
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

export const createIssueTool = tool(
  'youtrack_create_issue',
  `Create a new YouTrack issue. Default project is ${YT_PROJECT}. To add screenshots or other files shared in the Slack thread, call youtrack_attach_files afterwards (in Slack).`,
  {
    summary: z.string().describe('Issue title/summary.'),
    description: z.string().describe('Issue description (Markdown supported).').optional(),
    project: z.string().describe(`Project key (default "${YT_PROJECT}").`).optional(),
    type: z
      .string()
      .describe(`Issue type: ${ISSUE_TYPES.join(', ')} (default "${DEFAULT_TYPE}").`)
      .optional(),
    priority: z
      .string()
      .describe(`Priority: ${PRIORITIES.join(', ')} (default "${DEFAULT_PRIORITY}").`)
      .optional(),
    assignee: z.string().describe('Assignee login (e.g. "jane.doe"). Omit for unassigned.').optional(),
  },
  async ({ summary, description, project, type, priority, assignee }) => {
    try {
      const issue = await createIssue({ summary, description, project, type, priority, assignee });
      return textResult(`Issue created: **${issue.idReadable}** — ${issue.summary}\n${issueUrl(issue.idReadable)}`);
    } catch (e) {
      return toolError('YouTrack error', e);
    }
  },
);

export const updateIssueTool = tool(
  'youtrack_update_issue',
  'Update a YouTrack issue (change state, assignee, priority, add comment, etc.).',
  {
    issue_id: z.string().describe(`The issue ID (e.g. "${YT_PROJECT}-123").`),
    state: z.string().describe('New state (e.g. "In Progress", "Fixed", "Done").').optional(),
    assignee: z.string().describe('New assignee login.').optional(),
    priority: z
      .string()
      .describe(`New priority: ${PRIORITIES.join(', ')}.`)
      .optional(),
    summary: z.string().describe('New summary/title.').optional(),
    comment: z.string().describe('Add a comment to the issue.').optional(),
  },
  async ({ issue_id, state, assignee, priority, summary, comment }) => {
    try {
      const id = normalizeIssueId(issue_id);
      const safeId = encodeURIComponent(id);
      const customFields = [
        state && stateField(state),
        assignee && userField('Assignee', assignee),
        priority && enumField('Priority', priority),
      ].filter(Boolean);
      if (!summary && !customFields.length && !comment) {
        return textResult('Nothing to update: give a state, assignee, priority, summary or comment.', true);
      }
      // The summary and the fields go in one request; the comment is its own, sent at the same time
      await Promise.all([
        (summary || customFields.length) &&
          ytApi(`/api/issues/${safeId}?fields=idReadable`, {
            method: 'POST',
            body: { ...(summary && { summary }), ...(customFields.length && { customFields }) },
          }),
        comment && ytApi(`/api/issues/${safeId}/comments`, { method: 'POST', body: { text: comment } }),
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

/** Open issues youtrack_my_issues lists. */
const MY_ISSUES_LIMIT = 15;

export const myIssuesTool = tool(
  'youtrack_my_issues',
  'Get the current user\'s open issues. Quick shortcut for "what am I working on?".',
  {
    assignee: z.string().describe('Assignee login to check (e.g. "jane.doe"). Defaults to searching all.').optional(),
    state: z.string().describe('Filter by state (e.g. "In Progress", "Open"). Default: all unresolved.').optional(),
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
