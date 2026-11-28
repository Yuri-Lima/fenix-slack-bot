import { baseUrl, config } from '../config.js';
import { createTokenReader } from '../utils/tokens.js';
import { serviceClient } from './http.js';

const GL_BASE = baseUrl(config.gitlab.url);
const PROJECT_PATH = config.gitlab.project ? encodeURIComponent(config.gitlab.project) : null;
/** Branch used when a tool call names none. */
export const DEFAULT_BRANCH = config.gitlab.defaultBranch;

/** Calls under the project, `/api/v4/projects/:id`. */
const request = serviceClient({
  service: 'GitLab',
  base: GL_BASE && PROJECT_PATH ? `${GL_BASE}/api/v4/projects/${PROJECT_PATH}` : null,
  getToken: createTokenReader('GITLAB_TOKEN', '.gitlab_token'),
  configHint: 'gitlab.url and gitlab.project',
  auth: (token) => ({ 'PRIVATE-TOKEN': token }),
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
  [/\.env($|\.)/i, '.env files'],
  [/\.(pem|key|p12|pfx|jks|keystore)$/i, 'keys and certificates (.pem, .key, .p12, .pfx, .jks, .keystore)'],
  [/secret/i, 'anything named *secret*'],
  [/credential/i, 'anything named *credential*'],
  [/\.gitlab-ci/i, 'GitLab CI config'],
  [/docker-compose/i, 'docker-compose files'],
  [/\.(netrc|npmrc|pypirc)$/i, '.netrc, .npmrc, .pypirc'],
  [/id_(rsa|ed25519|ecdsa)/i, 'SSH keys (id_rsa, id_ed25519, id_ecdsa)'],
];

/** Human-readable list of blocked paths, for the system prompt. */
export const BLOCKED_PATHS_DESCRIPTION = BLOCKED_PATHS.map(([, d]) => d).join(', ');

/**
 * @param {string} filePath - Repository-relative path
 * @returns {boolean}
 */
export function isBlockedPath(filePath) {
  return filePath
    .split('/')
    .filter(Boolean)
    .some((segment) => BLOCKED_PATHS.some(([pattern]) => pattern.test(segment)));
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
