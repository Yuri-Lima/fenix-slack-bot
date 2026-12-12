import { errorText } from '../utils/helpers.js';

/** Timeout for every outbound API request (TeamCity, GitLab, YouTrack, Grafana, Slack files). */
export const FETCH_TIMEOUT_MS = 15_000;

/**
 * Options for every Anthropic SDK client Fenix creates outside the agent (translation, billing). The SDK's own
 * default is a 10-minute timeout with 2 retries, so one stuck call could hold a modal or a batch for half an hour;
 * this caps it at 2 attempts of 1 minute. A translation of the largest batch (8000 output tokens) fits in that.
 */
export const ANTHROPIC_CLIENT_OPTIONS = { timeout: 60_000, maxRetries: 1 };

/**
 * Throw a uniform "not configured" error when a service's base URL or token is
 * missing, so every integration reports configuration problems the same way.
 * @param {string} service - Display name, e.g. 'TeamCity'
 * @param {{ base: string | null, token: string | null, configHint: string }} parts
 * @returns {void}
 */
export function requireConfigured(service, { base, token, configHint }) {
  if (!base) throw new Error(`${service} not configured (${configHint} in fenix.config.json)`);
  if (!token) throw new Error(`${service} authentication not configured`);
}

/**
 * `fetch` with the shared timeout and uniform errors: `<Service> API error (HTTP n)` for a non-2xx response,
 * `<Service> API not reachable (…)` when there is none (timeout, network).
 * @param {string} service - Display name used in error messages
 * @param {string | URL} url
 * @param {RequestInit & { timeoutMs?: number }} [init]
 * @returns {Promise<Response>}
 */
export async function httpRequest(service, url, init = {}) {
  const { timeoutMs = FETCH_TIMEOUT_MS, ...rest } = init;
  /** @type {Response} */
  let res;
  try {
    res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new Error(`${service} API not reachable (${errorText(e)})`, { cause: e });
  }
  if (!res.ok) {
    // Its body is never read: let the connection go now, not when the response is collected
    await res.body?.cancel().catch(() => {});
    const err = /** @type {Error & { status?: number }} */ (new Error(`${service} API error (HTTP ${res.status})`));
    err.status = res.status;
    throw err;
  }
  return res;
}

/** @param {string} token */
const bearer = (token) => ({ Authorization: `Bearer ${token}` });

/**
 * The one way Fenix builds a client for an external API: every call checks that the base URL and the token are
 * configured (requireConfigured), adds the auth header, and goes through httpRequest (shared timeout, uniform
 * error).
 * @param {object} spec
 * @param {string} spec.service - display name, e.g. 'TeamCity'
 * @param {string | null} spec.base - base URL every path is appended to; null when not configured
 * @param {() => string | null} spec.getToken - from createTokenReader()
 * @param {string} spec.configHint - the fenix.config.json keys to set when `base` is missing
 * @param {(token: string) => Record<string, string>} [spec.auth] - the auth header; Bearer by default
 * @param {RequestRedirect} [spec.redirect] - 'error' for an auth header fetch would send on to another host
 * @returns {(path: string, init?: RequestInit & { timeoutMs?: number }) => Promise<Response>}
 */
export function serviceClient({ service, base, getToken, configHint, auth = bearer, redirect }) {
  return (path, init = {}) => {
    const token = getToken();
    requireConfigured(service, { base, token, configHint });
    return httpRequest(service, `${base}${path}`, {
      ...init,
      ...(redirect && { redirect }),
      headers: { ...auth(/** @type {string} */ (token)), .../** @type {Record<string, string>} */ (init.headers) },
    });
  };
}
