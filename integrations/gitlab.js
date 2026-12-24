import { baseUrl, config } from '../config.js';
import { createTokenReader } from '../utils/tokens.js';
import { serviceClient } from './http.js';

const GL_BASE = baseUrl(config.gitlab.url);
const PROJECT_PATH = config.gitlab.project ? encodeURIComponent(config.gitlab.project) : null;
/** Branch used when a tool call names none. */
export const DEFAULT_BRANCH = config.gitlab.defaultBranch;
/** Entries per page of a list, GitLab's most. */
const PER_PAGE = 100;
/** Pages of changed pipelines read at once: far more than a day has. */
const MAX_PAGES = 20;

/** Calls under the project, `/api/v4/projects/:id`. */
const request = serviceClient({
  service: 'GitLab',
  base: GL_BASE && PROJECT_PATH ? `${GL_BASE}/api/v4/projects/${PROJECT_PATH}` : null,
  getToken: createTokenReader('GITLAB_TOKEN', '.gitlab_token'),
  configHint: 'gitlab.url and gitlab.project',
  auth: (token) => ({ 'PRIVATE-TOKEN': token }),
  // fetch drops an Authorization header when it follows a redirect to another host, but not this one
  redirect: 'error',
});

/**
 * A path with its query parameters (unset ones left out).
 * @param {string} path
 * @param {Record<string, string | number | boolean | undefined>} params
 */
const withQuery = (path, params) => {
  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null) query.set(k, String(v));
  return query.size ? `${path}?${query}` : path;
};

/**
 * Sensitive paths the codebase tools never expose, as `[pattern, description]`.
 * Matched against every segment of a path, so a blocked directory hides its
 * contents too. The descriptions feed the agent's system prompt.
 * @type {Array<[RegExp, string]>}
 */
const BLOCKED_PATHS = [
  [/\.env(rc)?($|[^a-z0-9])/i, '.env files and .envrc'],
  [
    /\.(pem|key|p12|pfx|p8|jks|keystore|kdbx|ppk|asc|gpg|ovpn)$/i,
    'keys and certificates (.pem, .key, .p12, .pfx, .p8, .jks, .keystore, .ppk, .ovpn, ...)',
  ],
  [/secret/i, 'anything named *secret*'],
  [/credential/i, 'anything named *credential*'],
  [/\.gitlab-ci/i, 'GitLab CI config'],
  [/docker-compose|^compose([.-].*)?\.ya?ml$/i, 'docker-compose and compose files'],
  [
    /\.(netrc|npmrc|pypirc|pgpass|yarnrc(\.yml)?|htpasswd|my\.cnf)$/i,
    '.netrc, .npmrc, .pypirc, .pgpass, .htpasswd, ...',
  ],
  [/id_(rsa|ed25519|ecdsa|dsa)/i, 'SSH keys (id_rsa, id_ed25519, id_ecdsa)'],
  [
    /^kube_?config($|\.)|\.kubeconfig$|^\.(kube|aws|ssh|docker|dockerconfigjson|gnupg)$/i,
    'kubeconfig, .aws, .ssh and .docker folders',
  ],
  [/\.tfstate($|\.)|\.tfvars/i, 'Terraform state and variables'],
  [/^\.?(password|passwd|token)s?\.(ya?ml|json|txt|ini|toml|csv|properties|conf|cfg)$/i, 'password and token files'],
  [/^\.?vault.*(\.ya?ml|pass(word)?)$/i, 'vault files'],
  [/^service[-_]?account.*\.json$/i, 'service account keys'],
];

/** Human-readable list of blocked paths, for the system prompt. */
export const BLOCKED_PATHS_DESCRIPTION = BLOCKED_PATHS.map(([, d]) => d).join(', ');

/**
 * Whether a path is one of them, or no plain path at all (".." segments).
 * @param {string} filePath - Repository-relative path
 * @returns {boolean}
 */
export function isBlockedPath(filePath) {
  return filePath
    .split('/')
    .filter(Boolean)
    .some((segment) => segment === '..' || BLOCKED_PATHS.some(([pattern]) => pattern.test(segment)));
}

/**
 * GET a project-scoped API path, e.g. `/search` or `/repository/tree`.
 * @param {string} projectPath - Path under `/projects/:id`
 * @param {Record<string, string | number | boolean | undefined>} [params]
 * @returns {Promise<any>}
 */
export async function glProjectApi(projectPath, params = {}) {
  return (await request(withQuery(projectPath, params), { headers: { Accept: 'application/json' } })).json();
}

/**
 * Raw file content at a ref.
 * @param {string} filePath
 * @param {string} ref
 * @returns {Promise<string>}
 */
export async function glRawFile(filePath, ref) {
  try {
    return (await request(withQuery(`/repository/files/${encodeURIComponent(filePath)}/raw`, { ref }))).text();
  } catch (e) {
    if (/** @type {any} */ (e).status === 404) throw new Error(`File not found: ${filePath} (ref: ${ref})`);
    throw e;
  }
}

/**
 * A pipeline as GitLab's API returns it; the fields Fenix reads. A list has no `yaml_errors` and no `user`.
 * @typedef {{ id: number, sha: string, ref: string, status: string, source: string, updated_at: string, web_url: string, yaml_errors?: string | null, user?: { username: string, name?: string } | null, duration?: number | null, detailed_status?: { label: string } }} Pipeline
 */

/** @typedef {{ name: string, web_url: string, allow_failure: boolean, failure_reason: string | null, duration: number | null }} Job */

/** @typedef {{ iid: number, title: string, state: string, draft?: boolean, sha: string, merge_commit_sha: string | null, squash_commit_sha?: string | null, target_branch: string, web_url: string, author: { username: string, name?: string, bot?: boolean } }} MergeRequest */

/**
 * @param {number} id
 * @returns {Promise<Pipeline>}
 */
export const pipeline = (id) => glProjectApi(`/pipelines/${id}`);

/**
 * The jobs that make a pipeline fail: failed in their last run, and not allowed to. Empty for a pipeline that is red
 * only because another CI reported a failed status on its commit.
 * @param {number} pipelineId
 * @returns {Promise<Job[]>}
 */
export async function failedJobs(pipelineId) {
  const jobs = /** @type {Job[]} */ (
    await glProjectApi(`/pipelines/${pipelineId}/jobs`, { 'scope[]': 'failed', per_page: PER_PAGE })
  );
  return jobs.filter((job) => !job.allow_failure);
}

/**
 * The pipelines that changed since a time, the one that changed first first.
 * @param {Date} since
 * @returns {Promise<Pipeline[]>}
 */
export async function pipelinesSince(since) {
  /** @type {Pipeline[]} */
  const found = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const listed = await glProjectApi('/pipelines', {
      updated_after: since.toISOString(),
      order_by: 'updated_at',
      sort: 'asc',
      per_page: PER_PAGE,
      page,
    });
    found.push(...listed);
    if (listed.length < PER_PAGE) break;
  }
  return found;
}

/**
 * @param {number} iid
 * @returns {Promise<MergeRequest>}
 */
export const mergeRequest = (iid) => glProjectApi(`/merge_requests/${iid}`);

/**
 * The merge request that brought a commit into a branch; null for a commit pushed directly.
 * @param {string} sha
 * @param {string} branch
 * @returns {Promise<MergeRequest | null>}
 */
export async function mergeRequestOf(sha, branch) {
  const all = /** @type {MergeRequest[]} */ (await glProjectApi(`/repository/commits/${sha}/merge_requests`));
  const merged = all.filter((mr) => mr.state === 'merged' && mr.target_branch === branch);
  return merged.find((mr) => [mr.merge_commit_sha, mr.squash_commit_sha].includes(sha)) ?? merged[0] ?? null;
}
