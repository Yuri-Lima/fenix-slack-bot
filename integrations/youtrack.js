import { baseUrl, config } from '../config.js';
import { errorText } from '../utils/helpers.js';
import { downloadSlackFile } from '../utils/slack.js';
import { createTokenReader } from '../utils/tokens.js';
import { serviceClient } from './http.js';

const YT_BASE = baseUrl(config.youtrack.url);
export const YT_PROJECT = config.youtrack.project;

/** Issue types offered when creating tickets; the first is the default. */
export const ISSUE_TYPES = ['Task', 'Bug', 'Feature'];
/** Priorities offered when creating tickets. */
export const PRIORITIES = ['Critical', 'Major', 'Normal', 'Minor'];
export const DEFAULT_TYPE = 'Task';
export const DEFAULT_PRIORITY = 'Normal';

const ISSUE_ID_RE = /^[A-Z]+-\d+$/;

const request = serviceClient({
  service: 'YouTrack',
  base: YT_BASE,
  getToken: createTokenReader('YOUTRACK_API_TOKEN', '.youtrack_token'),
  configHint: 'youtrack.url',
});

/**
 * A readable issue ID as YouTrack writes it: trimmed and upper-cased ("dev-123 " -> "DEV-123"). Every tool takes
 * IDs through this, so they all accept the same forms.
 * @param {string} id
 * @returns {string}
 * @throws when it is not an issue ID
 */
export function normalizeIssueId(id) {
  const normalized = id.trim().toUpperCase();
  if (!ISSUE_ID_RE.test(normalized)) throw new Error(`Invalid issue ID format: "${id}"`);
  return normalized;
}

/**
 * A readable issue ID, normalized (normalizeIssueId) and encoded for a URL path.
 * @param {string} id
 * @returns {string}
 */
export const validateIssueId = (id) => encodeURIComponent(normalizeIssueId(id));

/**
 * @typedef {Object} YtIssue
 * @property {string} idReadable
 * @property {string} summary
 * @property {string} [description]
 * @property {number | null} [resolved]
 * @property {{ fullName?: string }} [reporter]
 * @property {Array<{ name: string, value: any }>} [customFields]
 * @property {Array<{ name: string }>} [tags]
 * @property {Array<{ author?: { fullName?: string }, text?: string }>} [comments]
 * @property {Array<{ direction?: string, linkType?: { name?: string }, issues?: Array<{ idReadable: string, summary: string }> }>} [links]
 */

/** The custom fields part of an issue `fields=` query, with what issueFacts() reads. */
export const ISSUE_CUSTOM_FIELDS = 'customFields(name,value(name,login,fullName,text))';

/**
 * A custom field's value on an issue.
 * @param {YtIssue} issue
 * @param {string} name - Field name (e.g. 'State', 'Assignee')
 * @returns {any} The field's `.value`, or undefined if not found
 */
function ytField(issue, name) {
  return issue.customFields?.find((f) => f.name === name)?.value;
}

/**
 * What people see of an issue's custom fields, with "?" (or "Unassigned") when one is not set.
 * @param {YtIssue} issue
 * @returns {{ state: string, type: string, priority: string, assignee: string }}
 */
export const issueFacts = (issue) => ({
  state: ytField(issue, 'State')?.name || '?',
  type: ytField(issue, 'Type')?.name || '?',
  priority: ytField(issue, 'Priority')?.name || '?',
  assignee: ytField(issue, 'Assignee')?.fullName || 'Unassigned',
});

/**
 * Issues matching a YouTrack query.
 * @param {string} query - YouTrack query language
 * @param {{ limit: number, fields?: string }} options - fields: beyond idReadable, summary and the custom fields
 * @returns {Promise<YtIssue[]>}
 */
export async function searchIssues(query, { limit, fields = '' }) {
  const params = new URLSearchParams({
    query,
    fields: ['idReadable,summary', fields, ISSUE_CUSTOM_FIELDS].filter(Boolean).join(','),
    $top: String(limit),
  });
  return (await ytApi(`/api/issues?${params}`)) || [];
}

/**
 * Web link to an issue.
 * @param {string} idReadable
 * @returns {string}
 */
export function issueUrl(idReadable) {
  return `${YT_BASE ?? '<youtrack-url>'}/issue/${idReadable}`;
}

/**
 * @param {string} path - Path under the YouTrack base URL, starting with `/`
 * @param {{ method?: string, body?: unknown }} [opts] - `body` is sent as JSON
 * @returns {Promise<any>} parsed JSON, or null for 204 responses
 */
export async function ytApi(path, { method = 'GET', body } = {}) {
  const res = await request(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return res.status === 204 ? null : res.json();
}

/**
 * Attach a file to an issue.
 * @param {string} idReadable
 * @param {string} fileName
 * @param {Buffer} content
 * @param {string} mimeType
 * @returns {Promise<any>}
 */
async function ytUploadAttachment(idReadable, fileName, content, mimeType) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(content)], { type: mimeType }), fileName);
  const path = `/api/issues/${validateIssueId(idReadable)}/attachments?fields=id,name`;
  return (await request(path, { method: 'POST', body: form })).json();
}

/** Largest file copied from Slack to an issue. */
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/**
 * Copy files from Slack to an issue: each is downloaded with the given token and uploaded as an attachment, so the
 * bytes never pass through the model. Used by the ticket shortcut and the agent's youtrack_attach_files tool.
 * @param {string} slackToken - the bot token, or the user token that read the conversation (its owner's own request)
 * @param {string} idReadable - e.g. "DEV-123"
 * @param {Array<{ name: string, mimetype?: string, url: string, size?: number }>} files
 * @returns {Promise<{ attached: string[], skipped: string[] }>} skipped: "name (reason)"
 */
export async function attachSlackFiles(slackToken, idReadable, files) {
  // Checked before any download, so a wrong ID costs no file transfers
  const issueId = normalizeIssueId(idReadable);
  /** @type {string[]} */
  const attached = [];
  /** @type {string[]} */
  const skipped = [];
  const limit = `over ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`;
  for (const f of files) {
    try {
      if ((f.size ?? 0) > MAX_ATTACHMENT_BYTES) {
        skipped.push(`${f.name} (${limit})`);
        continue;
      }
      const { data } = await downloadSlackFile(slackToken, f.url);
      if (data.byteLength > MAX_ATTACHMENT_BYTES) {
        skipped.push(`${f.name} (${limit})`);
        continue;
      }
      await ytUploadAttachment(issueId, f.name, data, f.mimetype || 'application/octet-stream');
      attached.push(f.name);
    } catch (e) {
      skipped.push(`${f.name} (${errorText(e)})`);
    }
  }
  return { attached, skipped };
}

// ── Custom field payloads ────────────────────────────────────────────────

/**
 * @param {string} name - Field name, e.g. 'Type'
 * @param {string} value - Enum value, e.g. 'Bug'
 */
export function enumField(name, value) {
  return { name, $type: 'SingleEnumIssueCustomField', value: { name: value, $type: 'EnumBundleElement' } };
}

/**
 * @param {string} name - Field name, e.g. 'Assignee'
 * @param {string} login
 */
export function userField(name, login) {
  return { name, $type: 'SingleUserIssueCustomField', value: { login, $type: 'User' } };
}

/**
 * @param {string} state - State value, e.g. 'In Progress'
 */
export function stateField(state) {
  return { name: 'State', $type: 'StateIssueCustomField', value: { name: state, $type: 'StateBundleElement' } };
}

/**
 * Create an issue in the configured project and return `{ idReadable, summary }`.
 * @param {{ summary: string, description?: string, type?: string, priority?: string, assignee?: string }} fields
 * @returns {Promise<{ idReadable: string, summary: string }>}
 */
export function createIssue({ summary, description = '', type = DEFAULT_TYPE, priority = DEFAULT_PRIORITY, assignee }) {
  /** @type {object[]} */
  const customFields = [enumField('Type', type), enumField('Priority', priority)];
  if (assignee) customFields.push(userField('Assignee', assignee));
  return ytApi('/api/issues?fields=idReadable,summary', {
    method: 'POST',
    body: { summary, description, project: { shortName: YT_PROJECT, $type: 'Project' }, customFields },
  });
}
