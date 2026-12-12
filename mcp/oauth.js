import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { dropExpired } from '../utils/expiry.js';
import { isOwner } from '../utils/input-guard.js';
import { jsonStore } from '../utils/json-file.js';
import { hashSecret, randomCode, randomToken, safeEqual } from '../utils/random-token.js';
import { DAY_SEC, nowSec } from '../utils/time.js';

// OAuth 2.1 authorization server for the MCP endpoint, so Claude app connectors
// can sign in (they cannot send a static bearer header). Follows the MCP
// authorization spec: protected-resource and authorization-server metadata,
// dynamic client registration restricted to allowed redirect URIs, PKCE (S256)
// authorization codes, and short-lived access tokens with rotating refresh
// tokens. An owner approves every sign-in: the page in their browser shows a code,
// they send Fenix `connect <code>` in Slack, and only then get Approve/Deny buttons
// (listeners/events/mcp-connect-command.js). Starting a sign-in is open to anyone, so
// it must not reach an owner by itself: whoever approves has the code from the very
// browser that will be signed in, and strangers cannot fill the owners' DMs.
// A sign-in ends when its approver is no longer an owner, when an owner signs it out
// (`connections`), and after SIGN_IN_TTL_SEC at the latest.
//
// Clients and tokens are persisted (tokens only as SHA-256 hashes) so deploys
// do not sign Claude out; pending approvals and authorization codes live in
// memory and expire within minutes.

const ACCESS_TOKEN_TTL_SEC = 60 * 60;
const REFRESH_TOKEN_TTL_SEC = 30 * DAY_SEC;
const AUTH_CODE_TTL_SEC = 60;
const PENDING_TTL_SEC = 5 * 60;
/** Longest a sign-in lasts, however often its tokens are refreshed. */
const SIGN_IN_TTL_SEC = 90 * DAY_SEC;
/** Sign-ins waiting at once, in all and from one address. */
const MAX_PENDING = 1000;
const MAX_PENDING_PER_ADDRESS = 5;
const MAX_CLIENTS = 500;
/** Clients one address may register in REGISTER_WINDOW_SEC. */
const MAX_REGISTRATIONS_PER_ADDRESS = 10;
const REGISTER_WINDOW_SEC = 60 * 60;
/** How a client may authenticate at the token endpoint; also what discovery advertises. */
const AUTH_METHODS = ['none', 'client_secret_post', 'client_secret_basic'];

const STORE_FILE = join(resolvePath(config.dataDir), 'mcp-oauth.json');

/**
 * @typedef {Object} OAuthClient
 * @property {string} clientId
 * @property {string | null} secretHash - null for public clients (token_endpoint_auth_method "none")
 * @property {string} name
 * @property {string[]} redirectUris
 * @property {number} createdAt
 * @property {string} [origin] - CIMD clients: origin of the client_id URL, shown to the approver
 * @property {number} [fetchedAt] - CIMD clients: when the metadata document was last read
 */

/**
 * @typedef {Object} TokenRecord
 * @property {string} clientId
 * @property {number} expiresAt
 * @property {string} approvedBy - Slack user who approved the sign-in
 * @property {string} [signInId] - the sign-in it belongs to; tokens from before there were IDs have none
 * @property {number} [signedInAt] - epoch seconds of the approval
 * @property {number} [issuedAt] - epoch seconds
 */

/** @typedef {{ clients: Record<string, OAuthClient>, accessTokens: Record<string, TokenRecord>, refreshTokens: Record<string, TokenRecord> }} OAuthStore */

/** Registered clients and token hashes; empty on first start or when the file cannot be read (clients re-register) */
const file = jsonStore(
  STORE_FILE,
  () => /** @type {OAuthStore} */ ({ clients: {}, accessTokens: {}, refreshTokens: {} }),
  { mode: 0o600 },
);
/** Registered clients and token hashes, read from data/ once. */
const db = () => file.get();

/** Drop expired tokens so the store does not grow without bound. */
function pruneExpired() {
  const now = nowSec();
  for (const table of [db().accessTokens, db().refreshTokens]) dropExpired(table, (t) => t.expiresAt <= now);
}

/** The sign-in a token belongs to; before sign-ins had IDs, all of one client's approver. @param {TokenRecord} t */
const signInOf = (t) => t.signInId ?? hashSecret(`${t.clientId}|${t.approvedBy}`).slice(0, 16);

/** Whether a token may be used: not expired, and approved by someone who is still an owner. @param {TokenRecord} t */
const isLive = (t) => t.expiresAt > nowSec() && isOwner(t.approvedBy);

/** Clients that have a live token. */
const signedInClients = () =>
  new Set(
    [...Object.values(db().accessTokens), ...Object.values(db().refreshTokens)].filter(isLive).map((t) => t.clientId),
  );

/**
 * Whether a redirect URI is one the deployment allows (exact match).
 * @param {string} uri
 * @returns {boolean}
 */
function isAllowedRedirect(uri) {
  return config.mcp.oauthRedirectUris.includes(uri);
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a requested redirect URI matches a registered one. Loopback http
 * redirects (native clients such as Claude Code) match on any port, per
 * RFC 8252 section 7.3; everything else must match exactly.
 * @param {string} requested
 * @param {string} registered
 * @returns {boolean}
 */
export function redirectMatches(requested, registered) {
  if (requested === registered) return true;
  try {
    const a = new URL(requested);
    const b = new URL(registered);
    return (
      a.protocol === 'http:' &&
      b.protocol === 'http:' &&
      LOOPBACK_HOSTS.has(a.hostname) &&
      a.hostname === b.hostname &&
      a.pathname === b.pathname &&
      a.search === b.search
    );
  } catch {
    return false;
  }
}

/** How long a fetched client metadata document is trusted before it is read again. */
const CIMD_MAX_AGE_SEC = 60 * 60;
const CIMD_TIMEOUT_MS = 5000;
const CIMD_MAX_BYTES = 10 * 1024;

/**
 * Whether a client_id is a Client ID Metadata Document URL Fenix may fetch:
 * HTTPS, on an allowed origin, with a path. Limiting origins keeps the
 * authorization server from fetching arbitrary URLs.
 * @param {string} clientId
 * @returns {boolean}
 */
export function isCimdClientId(clientId) {
  try {
    const url = new URL(clientId);
    return url.protocol === 'https:' && url.pathname !== '/' && config.mcp.cimdOrigins.includes(url.origin);
  } catch {
    return false;
  }
}

/**
 * A response's body as text, read only up to `max` bytes: null (and the rest left unread) when it is longer.
 * @param {Response} res
 * @param {number} max
 * @returns {Promise<string | null>}
 */
async function readCapped(res, max) {
  const reader = res.body?.getReader();
  if (!reader) return '';
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Fetch and validate a Client ID Metadata Document, then store the client.
 * The document must name itself as client_id, be a public client, and list
 * redirect URIs that are allowed (Claude's callbacks or loopback).
 * @param {string} clientId
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<OAuthClient | null>}
 */
async function resolveCimdClient(clientId, fetchImpl = fetch) {
  const res = await fetchImpl(clientId, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(CIMD_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const raw = await readCapped(res, CIMD_MAX_BYTES);
  if (raw === null) return null;
  const doc = JSON.parse(raw);
  if (doc?.client_id !== clientId) return null;
  if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') return null;
  const redirectUris = (Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [])
    .map(String)
    .filter((/** @type {string} */ uri) => isAllowedRedirect(uri) || isLoopback(uri));
  if (redirectUris.length === 0) return null;
  const origin = new URL(clientId).origin;
  /** @type {OAuthClient} */
  const client = {
    clientId,
    secretHash: null,
    name: String(doc.client_name || origin).slice(0, 80),
    redirectUris,
    createdAt: db().clients[clientId]?.createdAt ?? nowSec(),
    origin,
    fetchedAt: nowSec(),
  };
  db().clients[clientId] = client;
  file.save();
  return client;
}

/** @param {string} uri */
function isLoopback(uri) {
  try {
    const url = new URL(uri);
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

/**
 * The client for an /authorize request: a registered (DCR) client, or a CIMD
 * client read from its metadata document (re-read when older than an hour).
 * @param {string} clientId
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<OAuthClient | null>}
 */
async function resolveClient(clientId, fetchImpl) {
  const known = db().clients[clientId];
  if (!isCimdClientId(clientId)) return known || null;
  if (known?.fetchedAt && nowSec() - known.fetchedAt < CIMD_MAX_AGE_SEC) return known;
  try {
    return await resolveCimdClient(clientId, fetchImpl);
  } catch {
    return null;
  }
}

// ── Metadata ───────────────────────────────────────────────────────────

/** RFC 9728 protected-resource metadata. */
export function protectedResourceMetadata() {
  const base = config.mcp.publicUrl;
  return {
    resource: `${base}${config.mcp.path}`,
    authorization_servers: [base],
    bearer_methods_supported: ['header'],
    resource_name: 'Fenix',
  };
}

/** RFC 8414 authorization-server metadata. */
export function authorizationServerMetadata() {
  const base = config.mcp.publicUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    // Claude uses its published client identity (CIMD) when this and "none" are advertised
    client_id_metadata_document_supported: true,
  };
}

// ── Dynamic client registration (RFC 7591) ──────────────────────────────

/** @type {Map<string, { count: number, since: number }>} registrations per address in the current window */
const registrations = new Map();

/**
 * Count a registration against its address.
 * @param {string} address
 * @returns {boolean} whether it may register
 */
function mayRegister(address) {
  const now = nowSec();
  dropExpired(registrations, (r) => now - r.since >= REGISTER_WINDOW_SEC);
  const entry = registrations.get(address) ?? { count: 0, since: now };
  entry.count++;
  registrations.set(address, entry);
  return entry.count <= MAX_REGISTRATIONS_PER_ADDRESS;
}

/**
 * Register a client. Only allowed redirect URIs are accepted. When there are too many, the oldest without a sign-in
 * goes; a client that is signed in is never dropped.
 * @param {any} body - Registration request
 * @param {string | null} [address] - where it came from, when known
 * @returns {{ status: number, body: Record<string, unknown> }}
 */
export function registerClient(body, address = null) {
  const redirectUris = Array.isArray(body?.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (redirectUris.length === 0 || !redirectUris.every(isAllowedRedirect)) {
    return {
      status: 400,
      body: { error: 'invalid_redirect_uri', error_description: 'redirect_uris must be allowed Claude callback URLs' },
    };
  }
  const asked = body?.token_endpoint_auth_method ?? 'none';
  if (!AUTH_METHODS.includes(asked)) {
    return {
      status: 400,
      body: {
        error: 'invalid_client_metadata',
        error_description: `token_endpoint_auth_method must be one of ${AUTH_METHODS.join(', ')}`,
      },
    };
  }
  const busy = { status: 429, body: { error: 'temporarily_unavailable' } };
  if (address && !mayRegister(address)) return busy;
  if (Object.keys(db().clients).length >= MAX_CLIENTS) {
    const inUse = signedInClients();
    for (const p of pending.values()) if (p.status === 'approved') inUse.add(p.clientId);
    for (const c of authCodes.values()) inUse.add(c.clientId);
    // A client only waiting for its owner goes last, but goes: strangers can keep any number waiting
    const waitsFor = new Set([...pending.values()].map((p) => p.clientId));
    const oldest = Object.values(db().clients)
      .filter((c) => !inUse.has(c.clientId))
      .sort(
        (a, b) => Number(waitsFor.has(a.clientId)) - Number(waitsFor.has(b.clientId)) || a.createdAt - b.createdAt,
      )[0];
    if (!oldest) return busy;
    delete db().clients[oldest.clientId];
  }
  const method = asked;
  const clientId = `fenix-${randomToken(12)}`;
  const secret = method === 'none' ? null : randomToken();
  db().clients[clientId] = {
    clientId,
    secretHash: secret ? hashSecret(secret) : null,
    name: String(body?.client_name || 'MCP client').slice(0, 80),
    redirectUris,
    createdAt: nowSec(),
  };
  file.save();
  return {
    status: 201,
    body: {
      client_id: clientId,
      ...(secret && { client_secret: secret, client_secret_expires_at: 0 }),
      client_id_issued_at: db().clients[clientId].createdAt,
      client_name: db().clients[clientId].name,
      redirect_uris: redirectUris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: method,
    },
  };
}

// ── Authorization requests awaiting a human decision ────────────────────

/**
 * @typedef {Object} PendingRequest
 * @property {string} id - known to the waiting browser only
 * @property {string} code - shown in that browser, for an owner to send Fenix in Slack
 * @property {string | null} address
 * @property {string} clientId
 * @property {string} clientName
 * @property {string | null} clientOrigin - CIMD clients: verified origin of the client_id URL
 * @property {string} redirectUri
 * @property {string} codeChallenge
 * @property {string | null} state
 * @property {number} expiresAt
 * @property {'pending' | 'approved' | 'denied'} status
 * @property {string | null} decidedBy
 */

/** @type {Map<string, PendingRequest>} */
const pending = new Map();
/** @type {Map<string, { clientId: string, redirectUri: string, codeChallenge: string, approvedBy: string, expiresAt: number }>} */
const authCodes = new Map();

function prunePending() {
  const now = nowSec();
  dropExpired(pending, (p) => p.expiresAt <= now);
  dropExpired(authCodes, (c) => c.expiresAt <= now);
}

/**
 * Validate an /authorize request and create a pending approval.
 * @param {URLSearchParams} params
 * @param {{ fetchImpl?: typeof fetch, address?: string | null }} [options] - fetchImpl: reads Client ID Metadata
 *   Documents (tests inject one); address: where the request came from, when known
 * @returns {Promise<{ ok: true, request: PendingRequest } | { ok: false, status: number, error: string, redirect?: string }>}
 */
export async function startAuthorization(params, { fetchImpl, address = null } = {}) {
  prunePending();
  const client = await resolveClient(params.get('client_id') || '', fetchImpl);
  const redirectUri = params.get('redirect_uri') || '';
  // Never redirect to an unverified URI: errors before this point are shown, not redirected
  if (!client) return { ok: false, status: 400, error: 'Unknown client. Remove and re-add the connector.' };
  if (!client.redirectUris.some((registered) => redirectMatches(redirectUri, registered))) {
    return { ok: false, status: 400, error: 'Redirect URI not registered.' };
  }

  const state = params.get('state');
  /** @param {string} error */
  const fail = (error) => {
    const url = new URL(redirectUri);
    url.searchParams.set('error', error);
    if (state) url.searchParams.set('state', state);
    return { ok: /** @type {const} */ (false), status: 302, error, redirect: url.toString() };
  };
  if (params.get('response_type') !== 'code') return fail('unsupported_response_type');
  const codeChallenge = params.get('code_challenge') || '';
  if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
    return fail('invalid_request');
  }
  const fromAddress = address ? [...pending.values()].filter((p) => p.address === address).length : 0;
  if (pending.size >= MAX_PENDING || fromAddress >= MAX_PENDING_PER_ADDRESS) return fail('temporarily_unavailable');

  /** @type {PendingRequest} */
  const request = {
    id: randomToken(16),
    code: randomCode(),
    address,
    clientId: client.clientId,
    clientName: client.name,
    clientOrigin: client.origin ?? null,
    redirectUri,
    codeChallenge,
    state,
    expiresAt: nowSec() + PENDING_TTL_SEC,
    status: 'pending',
    decidedBy: null,
  };
  pending.set(request.id, request);
  return { ok: true, request };
}

/**
 * The waiting sign-in whose browser shows this code.
 * @param {string} code - as typed, any case
 * @returns {PendingRequest | null} null when unknown, expired, or already decided
 */
export function authorizationByCode(code) {
  prunePending();
  const wanted = code.toUpperCase();
  for (const p of pending.values()) if (p.status === 'pending' && p.code === wanted) return p;
  return null;
}

/**
 * Record an owner's decision on a pending request.
 * @param {string} id
 * @param {'approved' | 'denied'} decision
 * @param {string} userId - Slack user who decided (caller checks they are an owner)
 * @returns {PendingRequest | null} null when unknown, expired, or already decided
 */
export function decideAuthorization(id, decision, userId) {
  prunePending();
  const request = pending.get(id);
  if (request?.status !== 'pending') return null;
  request.status = decision;
  request.decidedBy = userId;
  return request;
}

/**
 * Where the browser waiting on /authorize should go next, once decided.
 * Issues the authorization code exactly once, on approval.
 * @param {string} id
 * @returns {{ status: 'pending' } | { status: 'expired' } | { status: 'done', redirect: string }}
 */
export function authorizationOutcome(id) {
  prunePending();
  const request = pending.get(id);
  if (!request) return { status: 'expired' };
  if (request.status === 'pending') return { status: 'pending' };
  pending.delete(id);
  const url = new URL(request.redirectUri);
  if (request.status === 'approved') {
    const code = randomToken();
    authCodes.set(code, {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      approvedBy: request.decidedBy || 'unknown',
      expiresAt: nowSec() + AUTH_CODE_TTL_SEC,
    });
    url.searchParams.set('code', code);
  } else {
    url.searchParams.set('error', 'access_denied');
  }
  if (request.state) url.searchParams.set('state', request.state);
  return { status: 'done', redirect: url.toString() };
}

// ── Token endpoint ──────────────────────────────────────────────────────

/**
 * Authenticate the client at the token endpoint (public clients need no secret).
 * @param {URLSearchParams} form
 * @param {string | undefined} authorization - HTTP Authorization header (client_secret_basic)
 * @returns {OAuthClient | null}
 */
function authenticateClient(form, authorization) {
  let clientId = form.get('client_id') || '';
  let secret = form.get('client_secret');
  if (authorization?.startsWith('Basic ')) {
    const [id, s] = Buffer.from(authorization.slice(6), 'base64').toString().split(':');
    clientId = decodeURIComponent(id || '');
    secret = decodeURIComponent(s || '');
  }
  const client = db().clients[clientId];
  if (!client) return null;
  if (client.secretHash === null) return client;
  return secret && safeEqual(hashSecret(secret), client.secretHash) ? client : null;
}

/**
 * Issue a new access/refresh token pair of a sign-in.
 * @param {Required<Omit<TokenRecord, 'expiresAt' | 'issuedAt'>>} signIn
 */
function issueTokens(signIn) {
  pruneExpired();
  const issuedAt = nowSec();
  const record = (/** @type {number} */ ttl) => ({
    ...signIn,
    issuedAt,
    expiresAt: Math.min(issuedAt + ttl, signIn.signedInAt + SIGN_IN_TTL_SEC),
  });
  const accessToken = randomToken();
  const refreshToken = randomToken();
  db().accessTokens[hashSecret(accessToken)] = record(ACCESS_TOKEN_TTL_SEC);
  db().refreshTokens[hashSecret(refreshToken)] = record(REFRESH_TOKEN_TTL_SEC);
  file.save();
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SEC,
    refresh_token: refreshToken,
  };
}

/**
 * Handle a token request (authorization_code with PKCE, or refresh_token with rotation).
 * @param {URLSearchParams} form
 * @param {string | undefined} authorization
 * @returns {{ status: number, body: Record<string, unknown> }}
 */
export function exchangeToken(form, authorization) {
  prunePending();
  const client = authenticateClient(form, authorization);
  if (!client) return { status: 401, body: { error: 'invalid_client' } };
  const grant = form.get('grant_type');

  if (grant === 'authorization_code') {
    const code = form.get('code') || '';
    const entry = authCodes.get(code);
    authCodes.delete(code); // single use, even when the exchange fails
    if (!entry || entry.clientId !== client.clientId || entry.redirectUri !== form.get('redirect_uri')) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }
    const verifier = form.get('code_verifier') || '';
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEqual(hashSecret(verifier), entry.codeChallenge)) {
      return { status: 400, body: { error: 'invalid_grant', error_description: 'PKCE verification failed' } };
    }
    const { clientId, approvedBy } = entry;
    return {
      status: 200,
      body: issueTokens({ clientId, approvedBy, signInId: randomToken(12), signedInAt: nowSec() }),
    };
  }

  if (grant === 'refresh_token') {
    const hash = hashSecret(form.get('refresh_token') || '');
    const entry = db().refreshTokens[hash];
    if (!entry || entry.clientId !== client.clientId || !isLive(entry)) {
      return { status: 400, body: { error: 'invalid_grant' } };
    }
    delete db().refreshTokens[hash]; // rotation: every refresh token works once
    const { clientId, approvedBy, signedInAt = nowSec() } = entry;
    return { status: 200, body: issueTokens({ clientId, approvedBy, signInId: signInOf(entry), signedInAt }) };
  }

  return { status: 400, body: { error: 'unsupported_grant_type' } };
}

/**
 * Name of the app a valid OAuth access token was issued to, or null.
 * @param {string} token
 * @returns {string | null}
 */
export function accessTokenClientName(token) {
  const entry = db().accessTokens[hashSecret(token)];
  if (!entry || !isLive(entry)) return null;
  return db().clients[entry.clientId]?.name || entry.clientId;
}

/**
 * A signed-in app.
 * @typedef {{ id: string, name: string, origin: string | null, approvedBy: string, signedInAt: number | null, lastUsedAt: number, endsAt: number }} SignIn
 *   lastUsedAt: when it last renewed its access, to the hour
 */

/**
 * The apps signed in now, newest first.
 * @returns {SignIn[]}
 */
export function listSignIns() {
  /** @type {Map<string, SignIn>} */
  const found = new Map();
  for (const t of Object.values(db().refreshTokens)) {
    if (!isLive(t)) continue;
    const id = signInOf(t);
    const client = db().clients[t.clientId];
    const known = found.get(id);
    if (known && known.endsAt >= t.expiresAt) continue;
    found.set(id, {
      id,
      name: client?.name || t.clientId,
      origin: client?.origin ?? null,
      approvedBy: t.approvedBy,
      signedInAt: t.signedInAt ?? null,
      lastUsedAt: t.issuedAt ?? t.expiresAt - REFRESH_TOKEN_TTL_SEC,
      endsAt: t.expiresAt,
    });
  }
  return [...found.values()].sort((a, b) => b.endsAt - a.endsAt);
}

/**
 * Sign an app out: its tokens stop working at once.
 * @param {string} id - SignIn id
 * @returns {boolean} whether it was signed in
 */
export function revokeSignIn(id) {
  const tables = [db().accessTokens, db().refreshTokens];
  const dropped = tables.map((table) => dropExpired(table, (t) => signInOf(t) === id)).some(Boolean);
  if (dropped) file.save();
  return dropped;
}
