import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// The one way Fenix reads its deployment's settings: fenix.config.json (or FENIX_CONFIG), over generic DEFAULTS.
// Owners, URLs, IDs and names live there, never in source.

const ROOT = dirname(fileURLToPath(import.meta.url));

/**
 * @typedef {Object} BuildConfigHint
 * @property {string} id - TeamCity build configuration ID
 * @property {string} description - What the configuration runs
 */

/**
 * @typedef {Object} FenixConfig
 * @property {string} teamName - Team the bot serves, used in the system prompt
 * @property {string[]} ownerIds - Slack user IDs of the owners: full access, admin tools and approvals
 * @property {string[]} allowedUserIds - Other Slack user IDs that may ask Fenix (no admin tools or commands)
 * @property {string} ownerName - Name shown in access-denied and error messages
 * @property {string | null} ownerTitle - How Fenix addresses an owner in replies to them, e.g. "my lord"; null for
 *   no title
 * @property {string | null} adminDmChannel - DM channel where messages from non-owners are forwarded
 * @property {{ url: string | null, botId: string | null, keyConfigs: BuildConfigHint[], buildkitBuilder: string | null }} teamcity
 *   buildkitBuilder: the buildx builder container on the agents, named in the check Fenix suggests after a memory kill.
 * @property {{ url: string | null, project: string | null, defaultBranch: string, notify: GitlabNotify, people: Record<string, string>, managers: Record<string, string> }} gitlab
 *   people: GitLab user name -> Slack user ID, for people whose Slack handle is not their GitLab user name.
 *   managers: GitLab user name -> Slack user ID of who is told instead, for people who are not in Slack.
 * @property {{ url: string | null, project: string }} youtrack
 * @property {{ url: string | null, botId: string | null, prometheusUid: string | null, lokiUid: string | null, replyMode: 'dm' | 'thread' | 'off', ignoreHosts: string[], postgresJob: string, app: MonitoredApp, hostProvider: string }} grafana
 *   Grafana alert analysis. replyMode 'dm' sends analyses to adminDmChannel (preview), 'thread' replies under the alert.
 *   ignoreHosts: name parts (case-insensitive) of servers never analysed, e.g. ["test"].
 *   postgresJob: Prometheus job of postgres_exporter, to tell a server without it from one whose exporter is down.
 *   app: the application the servers run, as alert analyses name it; hostProvider: where the servers are hosted,
 *   named in the next steps ("Check the server in the <hostProvider> console").
 * @property {string} contextFile - Markdown appended to the system prompt (team-specific knowledge)
 * @property {{ enabled: boolean, host: string, port: number, path: string, publicUrl: string | null, oauthRedirectUris: string[], cimdOrigins: string[], maxUploadMb: number, maxUploadTotalMb: number }} mcp
 *   MCP server: read-only tools for every caller, Slack send and edit for callers with the send scope. Static bearer
 *   FENIX_MCP_TOKEN for Claude Code; OAuth with Slack approval for Claude app connectors when publicUrl is set (only
 *   redirect URIs listed in oauthRedirectUris may register, client metadata is fetched only from cimdOrigins);
 *   uploads for slack_send_message up to maxUploadMb each, maxUploadTotalMb waiting at once.
 * @property {{ retentionMonths: number, budgets: UsageBudgets, billing: UsageBilling }} usage - Agent usage log: runs
 *   kept in the database for this many months, the spending limits checked before each agent reply, and the bill
 *   they follow
 * @property {TranslateConfig} translate - German messages translated for owners who do not read German
 * @property {WebConfig} web - Web pages Fenix reads when someone links one in a question (utils/web-context.js)
 * @property {string} timeZone - IANA time zone for times shown in Slack (alerts use it too)
 * @property {string} dataDir - Directory for persisted state (the database, feedback, holidays, ...), relative to the
 *   project root
 * @property {string} database - SQLite file in dataDir for state that must survive a restart (utils/db.js);
 *   ':memory:' keeps it in memory, one per process (tests)
 */

/**
 * The application on the monitored servers, as alert analyses name it and read its health checks.
 * @typedef {Object} MonitoredApp
 * @property {string} name - what people call it, e.g. "Acme"
 * @property {string} container - the container to restart when the app hangs, e.g. "acme-app"
 * @property {string | null} healthMetricPrefix - its health exporter's metrics start with this, e.g. "acme_"; null
 *   when it has none (no health checks are read)
 * @property {string} healthMetricSuffix - and end with this, e.g. "_from_py"
 */

/**
 * Telling people how GitLab pipelines ended (utils/gitlab-notify.js).
 * @typedef {Object} GitlabNotify
 * @property {'off' | 'listen' | 'owner' | 'on'} mode - 'listen' decides and logs but sends nothing, 'owner' sends
 *   every message to the owners instead, saying who would have got it, 'on' sends them
 * @property {string | null} channel - Slack channel ID for failures on the default branch and of scheduled
 *   pipelines; null sends those to nobody but the author
 */

/**
 * Spending limits in billed USD (estimates turned into the bill by UsageBilling, utils/billing.js). Owners are never
 * blocked; everyone else is checked before each reply. Set a limit to null to turn it off.
 * @typedef {Object} UsageBudgets
 * @property {number | null} userDailyUsd - Per person per day (in timeZone)
 * @property {number | null} userMonthlyUsd - Per person per calendar month (UTC, like the usage log)
 * @property {number | null} teamMonthlyUsd - Everyone except owners together, per month
 * @property {number | null} replyMaxUsd - Most one reply may cost; also applies to owners
 * @property {number | null} threadMaxUsd - A thread that has cost this much asks for a new thread
 * @property {number} warnAt - Share of a limit (0-1) from which the reply footer shows what is left
 * @property {Record<string, { dailyUsd?: number | null, monthlyUsd?: number | null, until?: string }>} perUser - Slack user
 *   ID -> own limits; `until` ("YYYY-MM-DD", in timeZone) is the last day they apply, after which the defaults do
 */

/**
 * Anthropic's bill for Fenix's API key(s), used to turn cost estimates into billed dollars (utils/billing.js).
 * Off until apiKeyIds is set and an Admin API key is in ANTHROPIC_ADMIN_KEY or ~/.anthropic_admin_key.
 * @typedef {Object} UsageBilling
 * @property {string[]} apiKeyIds - IDs ("apikey_...") of the Anthropic API keys only Fenix uses
 * @property {number} refreshHours - How often the bill is fetched
 */

/**
 * Translation of German messages for owners who do not read German (listeners/events/translate-watch.js). In channels
 * Fenix is in, German messages in threads such a person wrote in or was mentioned in, and top-level messages that
 * mention them, are translated in the thread with a mention. Off while userIds is empty.
 * @typedef {Object} TranslateConfig
 * @property {string[]} userIds - Owners (Slack user IDs) to translate for; IDs that are not owners are ignored
 * @property {'en' | 'pt-BR'} defaultLanguage - Language a person gets until they choose another
 * @property {number} batchSeconds - Messages arriving this soon after the first one are translated in one reply
 */

/**
 * Reading web pages from links people put in their questions. Off while sites is empty.
 * @typedef {Object} WebConfig
 * @property {string[]} sites - Sites whose pages are read, each with its subdomains, e.g. ["docs.example.com"]; links
 *   to any other site are named as not read
 * @property {number} pagesPerHour - Pages one person (owners excepted) may have read in an hour
 */

/** @type {FenixConfig} */
const DEFAULTS = {
  teamName: 'the engineering team',
  ownerIds: [],
  allowedUserIds: [],
  ownerName: 'the bot owner',
  ownerTitle: null,
  adminDmChannel: null,
  teamcity: { url: null, botId: null, keyConfigs: [], buildkitBuilder: null },
  gitlab: {
    url: null,
    project: null,
    defaultBranch: 'main',
    notify: { mode: 'off', channel: null },
    people: {},
    managers: {},
  },
  youtrack: { url: null, project: 'DEV' },
  grafana: {
    url: null,
    botId: null,
    prometheusUid: null,
    lokiUid: null,
    replyMode: 'dm',
    ignoreHosts: [],
    postgresJob: 'postgres-exporter',
    app: { name: 'the app', container: 'the app container', healthMetricPrefix: null, healthMetricSuffix: '' },
    hostProvider: 'the hosting provider',
  },
  contextFile: 'prompts/context.local.md',
  dataDir: 'data',
  database: 'fenix.db',
  usage: {
    retentionMonths: 12,
    budgets: {
      userDailyUsd: 3,
      userMonthlyUsd: 30,
      teamMonthlyUsd: 100,
      replyMaxUsd: 1,
      threadMaxUsd: 2,
      warnAt: 0.8,
      perUser: {},
    },
    billing: { apiKeyIds: [], refreshHours: 6 },
  },
  mcp: {
    enabled: false,
    host: '127.0.0.1',
    port: 8787,
    path: '/mcp',
    publicUrl: null,
    oauthRedirectUris: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'],
    // Largest image or video an MCP client may upload for slack_send_message, and all uploads held at once (on disk)
    maxUploadMb: 200,
    maxUploadTotalMb: 1024,
    // Origins whose Client ID Metadata Documents may be fetched (Claude's published client identities)
    cimdOrigins: ['https://claude.ai', 'https://claude.com'],
  },
  translate: { userIds: [], defaultLanguage: 'en', batchSeconds: 15 },
  web: { sites: [], pagesPerHour: 10 },
  timeZone: 'UTC',
};

/** Settings that take one of a few values. @type {Record<string, { of: (c: FenixConfig) => string, values: string[] }>} */
const CHOICES = {
  'gitlab.notify.mode': { of: (c) => c.gitlab.notify.mode, values: ['off', 'listen', 'owner', 'on'] },
  'grafana.replyMode': { of: (c) => c.grafana.replyMode, values: ['dm', 'thread', 'off'] },
  'translate.defaultLanguage': { of: (c) => c.translate.defaultLanguage, values: ['en', 'pt-BR'] },
};

/**
 * Refuse a value Fenix does not know: a mistyped mode must stop the start, not send messages nobody turned on.
 * @param {FenixConfig} c
 * @returns {FenixConfig} the same settings
 */
export function checkChoices(c) {
  for (const [name, { of, values }] of Object.entries(CHOICES)) {
    const value = of(c);
    if (!values.includes(value)) {
      throw new Error(`fenix.config.json: ${name} is ${JSON.stringify(value)}; it must be one of ${values.join(', ')}`);
    }
  }
  return c;
}

/**
 * Load `fenix.config.json` (or the file named by FENIX_CONFIG) over the defaults.
 * Deployment-specific values live there so the source stays generic; see
 * `fenix.config.example.json`.
 * @returns {FenixConfig}
 */
function loadConfig() {
  const path = resolvePath(process.env.FENIX_CONFIG || 'fenix.config.json');
  const file = existsSync(path) ? JSON.parse(readFileSync(path, 'utf-8')) : {};
  return {
    ...DEFAULTS,
    ...file,
    teamcity: { ...DEFAULTS.teamcity, ...file.teamcity },
    gitlab: {
      ...DEFAULTS.gitlab,
      ...file.gitlab,
      notify: { ...DEFAULTS.gitlab.notify, ...file.gitlab?.notify },
    },
    youtrack: { ...DEFAULTS.youtrack, ...file.youtrack },
    grafana: {
      ...DEFAULTS.grafana,
      ...file.grafana,
      app: { ...DEFAULTS.grafana.app, ...file.grafana?.app },
    },
    usage: {
      ...DEFAULTS.usage,
      ...file.usage,
      budgets: { ...DEFAULTS.usage.budgets, ...file.usage?.budgets },
      billing: { ...DEFAULTS.usage.billing, ...file.usage?.billing },
    },
    // The public URL is normalised like every service URL, so a trailing slash never doubles in OAuth links
    mcp: { ...DEFAULTS.mcp, ...file.mcp, publicUrl: baseUrl(file.mcp?.publicUrl ?? null) },
    translate: { ...DEFAULTS.translate, ...file.translate },
    web: { ...DEFAULTS.web, ...file.web },
  };
}

/**
 * @param {string} path
 * @returns {string}
 */
export function resolvePath(path) {
  return isAbsolute(path) ? path : join(ROOT, path);
}

/**
 * Strip a trailing slash so URLs can be joined with `${base}/path`.
 * @param {string | null} url
 * @returns {string | null}
 */
export function baseUrl(url) {
  return url ? url.replace(/\/+$/, '') : null;
}

/** Fenix's settings, read once at start. */
export const config = checkChoices(loadConfig());
