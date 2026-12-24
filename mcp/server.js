import { createServer } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createIgnoreHostsTool } from '../agent/tools/grafana.js';
import { createSlackMcpTools, READ_ONLY_TOOLS } from '../agent/tools/index.js';
import { config } from '../config.js';
import { isSigned, webhookToken } from '../integrations/gitlab-webhook.js';
import packageJson from '../package.json' with { type: 'json' };
import { errorText } from '../utils/helpers.js';
import { safeEqual } from '../utils/random-token.js';
import { createTokenReader } from '../utils/tokens.js';
import { recordUsage, ruleBasedRun } from '../utils/usage-store.js';
import { clientForToken, STATIC_CLIENT_NAME } from './clients.js';
import {
  accessTokenClientName,
  authorizationOutcome,
  authorizationServerMetadata,
  exchangeToken,
  protectedResourceMetadata,
  registerClient,
  startAuthorization,
} from './oauth.js';
import { requestSendApproval } from './send-approval.js';
import { deleteUploadFile, storeUploadStream, takeUpload, UPLOAD_TTL_SEC } from './uploads.js';

// MCP server for Claude Code and other clients: Fenix's read-only tools over Streamable HTTP, plus the tools that
// change Slack (slack_send_message, slack_edit_message) for callers with the send scope (the static token and
// registered clients given it; never OAuth sign-ins).
// Stateless (a fresh server per request), protected by a bearer token, and
// every tool call is recorded in the usage log as kind 'mcp'. It reuses the
// exact tool definitions the Slack agent uses, so there is one source per tool.

const getToken = createTokenReader('FENIX_MCP_TOKEN', '.fenix_mcp_token');
/** Seconds between attempts to bind when the listen address is not available yet. */
const RETRY_SEC = 30;
/** Paths left out of the request log: health checks and the sign-in page's status polling. */
const QUIET_PATHS = new Set(['/healthz', '/authorize/status']);

/**
 * A header or parameter value made safe for a single log line.
 * @param {unknown} value
 * @returns {string}
 */
const logSafe = (value) =>
  String(value ?? '-')
    .replace(/[^\x20-\x7e]|"/g, '')
    .slice(0, 120);

/**
 * The OAuth error code from a response body, for the request log.
 * @param {any} body
 * @returns {string}
 */
const oauthErrorDetail = (body) => (body?.error ? ` error=${logSafe(body.error)}` : '');

const INSTRUCTIONS =
  'Fenix is the team DevOps assistant. Use these tools for CI builds and test failures (TeamCity), flaky tests, ' +
  'server health from Grafana metrics and logs, the GitLab codebase, YouTrack issues, Fenix usage, and the people ' +
  'in Slack with their availability (slack_users) and the channels Fenix can post in (slack_channels). ' +
  'All tools are read-only, except where noted.';
const OWNER_INSTRUCTIONS =
  'slack_send_message posts as Fenix to a channel, a DM or a thread. Use it when the user asks to send, post or DM ' +
  'something in Slack; write the finished message in Slack mrkdwn first. If a channel name is not found, check ' +
  'slack_channels for the exact name before suggesting an invite. Before DMing someone, use slack_users to ' +
  'pick the right person and mention it to the user if they are away, on vacation or otherwise unavailable. ' +
  'slack_edit_message replaces the text of a message Fenix posted, by its link.';

/**
 * Constant-time check of an Authorization header against the expected token.
 * @param {string | undefined} header
 * @param {string} token
 * @returns {boolean}
 */
export function isAuthorized(header, token) {
  return safeEqual(header || '', `Bearer ${token}`);
}

/**
 * The shell command a connection runs to upload a file to attach (bytes never pass through the model).
 * Token files follow the setup convention: ~/.fenix_mcp_token for Claude Code, ~/.fenix_mcp_token_<client> otherwise.
 * @param {string} base - public origin of the endpoint
 * @param {string} clientName
 * @returns {string}
 */
export function uploadHint(base, clientName) {
  const tokenFile = clientName === STATIC_CLIENT_NAME ? '~/.fenix_mcp_token' : `~/.fenix_mcp_token_${clientName}`;
  return (
    `curl -sS -T <path to file> "${base}/uploads?filename=<file name>" -H "Authorization: Bearer $(cat ${tokenFile})"` +
    ` (PNG, JPEG, GIF, WebP, MP4, MOV, WebM, PDF or a UTF-8 text/log file up to ${config.mcp.maxUploadMb} MB; ` +
    'replies {"upload_id": ...}, ' +
    'valid 1 hour)'
  );
}

/**
 * Who a request comes from, by its bearer token: the static FENIX_MCP_TOKEN (Claude Code, which asks
 * before each tool call, so it sends without approval), a registered client (scripts/mcp-client.js),
 * or a Claude app connector signed in with OAuth (read-only).
 * @param {string} header - Authorization header
 * @param {string} staticToken
 * @param {boolean} oauth - whether OAuth sign-in is on
 * @returns {import('./clients.js').McpCaller | null}
 */
function identifyCaller(header, staticToken, oauth) {
  if (isAuthorized(header, staticToken))
    return { name: STATIC_CLIENT_NAME, scopes: ['read', 'send'], sendApproval: 'none' };
  const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!bearer) return null;
  const registered = clientForToken(bearer);
  if (registered) return registered;
  const app = oauth ? accessTokenClientName(bearer) : null;
  if (!app) return null;
  const slug =
    app
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'connector';
  return { name: `app-${slug}`, scopes: ['read'], sendApproval: 'slack' };
}

/**
 * An MCP server exposing the read-only tools (plus `readOnly` extras such as slack_users), and
 * `owner` tools (which change things) for callers allowed to use them. Each call is recorded in
 * the usage log under the caller's name.
 * @param {{ readOnly?: any[], owner?: any[], caller?: import('./clients.js').McpCaller }} [options]
 * @returns {McpServer}
 */
function buildMcpServer({ readOnly = [], owner: ownerTools = [], caller } = {}) {
  const server = new McpServer(
    { name: 'fenix', version: packageJson.version },
    { instructions: ownerTools.length ? `${INSTRUCTIONS} ${OWNER_INSTRUCTIONS}` : INSTRUCTIONS },
  );
  const tools = [
    ...[...READ_ONLY_TOOLS, ...readOnly].map((t) => ({ t, annotations: { readOnlyHint: true } })),
    ...ownerTools.map((t) => ({
      t,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    })),
  ];
  for (const { t, annotations } of tools) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: t.inputSchema, annotations },
      /** @type {any} */ (
        async (/** @type {any} */ args, /** @type {any} */ extra) => {
          const startedAt = Date.now();
          /** @type {any} */
          let result;
          try {
            result = await t.handler(args, extra);
            return result;
          } finally {
            recordUsage({
              ...ruleBasedRun('mcp', t.name, startedAt),
              ...(caller ? { userName: caller.name } : {}),
              outcome: result && !result.isError ? 'ok' : 'error',
              tools: { [t.name]: 1 },
            });
          }
        }
      ),
    );
  }
  return server;
}

/** Largest request body accepted on the OAuth endpoints. */
const MAX_BODY_BYTES = 64 * 1024;
/** Largest webhook delivery accepted: a pipeline event lists every job. */
const MAX_WEBHOOK_BYTES = 1024 * 1024;

/** Thrown when a request body is over its limit; answered with 413. */
class BodyTooLarge extends Error {}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<string>}
 */
function readBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new BodyTooLarge('body too large'));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(body));
}

/** @param {string} s */
const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] || c);

/**
 * Page shown while an owner approves the sign-in in Slack, with the code they send Fenix; it polls and then
 * follows the redirect back to the client.
 * @param {import('./oauth.js').PendingRequest} request
 * @returns {string}
 */
function waitingPage(request) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect in Slack · Fenix</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#1d1c1d}h1{font-size:1.4rem}p{line-height:1.5}#s{color:#616061}code{display:inline-block;font-size:1.4rem;background:#f4f4f4;padding:.4rem .8rem;border-radius:.4rem;user-select:all}</style></head>
<body><h1>Connect in Slack</h1>
<p><strong>${escapeHtml(request.clientName)}</strong> wants to use Fenix's read-only tools. A Fenix owner sends this to Fenix in a Slack DM and then clicks <strong>Approve</strong>:</p>
<p><code>connect ${request.code}</code></p>
<p>Never send a code someone else gave you: it would sign in their computer.</p>
<p id="s">Waiting for approval… this page continues on its own.</p>
<script>
const id=${JSON.stringify(request.id)};
async function poll(){
  try{const r=await fetch('/authorize/status?id='+encodeURIComponent(id),{cache:'no-store'});const j=await r.json();
    if(j.status==='done'){location.replace(j.redirect);return}
    if(j.status==='expired'){document.getElementById('s').textContent='This request expired. Start the connection again.';return}
  }catch(e){}
  setTimeout(poll,2000);
}
poll();
</script></body></html>`;
}

/** Addresses of a proxy or container in between, which stand for everyone. */
const PRIVATE = new BlockList();
for (const [net, prefix] of /** @type {Array<[string, number]>} */ ([
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['127.0.0.0', 8],
])) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
PRIVATE.addSubnet('fc00::', 7, 'ipv6');
PRIVATE.addSubnet('fe80::', 10, 'ipv6');
PRIVATE.addAddress('::1', 'ipv6');

/**
 * The address a request comes from, for the sign-in limits: what the HTTPS proxy in front saw (the last entry of
 * X-Forwarded-For, which a caller cannot forge), an IPv6 address by its /64 network. Null without a proxy, or when
 * it saw only another proxy's address; the limits per address do not apply then.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string | null}
 */
export function proxiedAddress(req) {
  const seen = String(req.headers['x-forwarded-for'] ?? '')
    .split(',')
    .at(-1)
    ?.trim();
  // An IPv4 address the proxy wrote in its IPv6 form (::ffff:a.b.c.d) is that IPv4 address
  const last = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(seen ?? '')?.[1] ?? seen;
  if (!last || !isIP(last) || PRIVATE.check(last, isIP(last) === 6 ? 'ipv6' : 'ipv4')) return null;
  if (isIP(last) === 4) return last;
  const [head, tail = ''] = last.split('::');
  const groups = (/** @type {string} */ part) => (part ? part.split(':') : []);
  const zeros = last.includes('::') ? 8 - groups(head).length - groups(tail).length : 0;
  return [...groups(head), ...Array(Math.max(zeros, 0)).fill('0'), ...groups(tail)].slice(0, 4).join(':');
}

/** @typedef {'health' | 'resourceMetadata' | 'authServerMetadata' | 'register' | 'authorize' | 'authorizeStatus' | 'token' | 'uploads' | 'mcp' | 'gitlabWebhook'} RouteName */

/**
 * One HTTP route of the endpoint. ROUTE_POLICY in utils/safety-gate.js says what each may do, and policyErrors()
 * checks the two agree, so a new route needs a policy.
 * @typedef {Object} McpRoute
 * @property {RouteName} name
 * @property {(mcpPath: string) => string[]} paths - the paths it answers, given config.mcp.path
 * @property {string[]} [methods] - the methods it takes (any when left out); others get 405
 * @property {'none' | 'mcp' | 'gitlab'} auth - who the caller must prove to be before it runs: anyone, a signed-in MCP
 *   caller (identifyCaller()), or GitLab's webhook (isSigned()); the last exists only when Fenix tells about pipelines
 * @property {boolean} oauth - whether it exists only when OAuth sign-in is on (mcp.publicUrl)
 */

/**
 * What a route does, given the request; it may return detail for the request log (never tokens or the query string).
 * `caller` is set for routes with `auth` 'mcp', `body` for those with 'gitlab'.
 * @typedef {(request: { req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL, caller: import('./clients.js').McpCaller, body: string }) => Promise<string | void> | string | void} RouteHandler
 */

/** Every HTTP route of the endpoint, in the order they are matched. @type {readonly McpRoute[]} */
export const MCP_ROUTES = Object.freeze([
  { name: 'health', paths: () => ['/healthz'], auth: 'none', oauth: false },
  {
    name: 'resourceMetadata',
    paths: (mcpPath) => ['/.well-known/oauth-protected-resource', `/.well-known/oauth-protected-resource${mcpPath}`],
    auth: 'none',
    oauth: true,
  },
  { name: 'authServerMetadata', paths: () => ['/.well-known/oauth-authorization-server'], auth: 'none', oauth: true },
  { name: 'register', paths: () => ['/register'], methods: ['POST'], auth: 'none', oauth: true },
  { name: 'authorize', paths: () => ['/authorize'], methods: ['GET'], auth: 'none', oauth: true },
  { name: 'authorizeStatus', paths: () => ['/authorize/status'], methods: ['GET'], auth: 'none', oauth: true },
  { name: 'token', paths: () => ['/token'], methods: ['POST'], auth: 'none', oauth: true },
  { name: 'uploads', paths: () => ['/uploads'], methods: ['POST', 'PUT'], auth: 'mcp', oauth: false },
  { name: 'mcp', paths: (mcpPath) => [mcpPath], methods: ['POST'], auth: 'mcp', oauth: false },
  { name: 'gitlabWebhook', paths: () => ['/webhooks/gitlab'], methods: ['POST'], auth: 'gitlab', oauth: false },
]);

/**
 * Start the HTTP endpoint when enabled in config. Refuses to start without a token.
 * Serves the MCP endpoint plus, when mcp.publicUrl is set, the OAuth endpoints
 * Claude app connectors use to sign in (an owner sends Fenix the page's code in Slack and approves).
 * @param {{ info: (msg: string) => void, error: (msg: string) => void }} logger
 * @param {any} [slack] - Slack WebClient, for the Slack tools and an owner's approval of drafts and sign-ins
 * @param {{ receive: (payload: any) => void } | null} [gitlab] - takes GitLab's webhook deliveries
 *   (utils/gitlab-notify.js); without it, or without the signing token, the webhook route is not served
 * @returns {import('node:http').Server | null}
 */
export function startMcpServer(logger, slack, gitlab = null) {
  const { enabled, host, port, path, publicUrl } = config.mcp;
  if (!enabled) return null;
  const token = getToken();
  if (!token) {
    logger.error('MCP server not started: FENIX_MCP_TOKEN is not set');
    return null;
  }
  const oauth = Boolean(publicUrl && slack && config.ownerIds.length);
  const challenge = oauth ? `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource"` : 'Bearer';
  // Created once so their Slack directory caches outlive a single stateless request
  const slackTools = slack ? createSlackMcpTools(slack) : null;
  const uploadBase = publicUrl || `http://${host}:${port}`;

  /** What each route does; MCP_ROUTES says where and for whom. @type {Record<RouteName, RouteHandler>} */
  const handlers = {
    health: ({ res }) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    },
    resourceMetadata: ({ res }) => sendJson(res, 200, protectedResourceMetadata()),
    authServerMetadata: ({ res }) => sendJson(res, 200, authorizationServerMetadata()),
    register: async ({ req, res }) => {
      const r = registerClient(JSON.parse((await readBody(req)) || '{}'), proxiedAddress(req));
      sendJson(res, r.status, r.body);
      return oauthErrorDetail(r.body);
    },
    authorize: async ({ req, res, url }) => {
      const r = await startAuthorization(url.searchParams, { address: proxiedAddress(req) });
      if (!r.ok) {
        if (r.redirect) res.writeHead(302, { Location: r.redirect }).end();
        else res.writeHead(r.status, { 'Content-Type': 'text/plain' }).end(r.error);
      } else {
        res
          .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
          .end(waitingPage(r.request));
      }
      return ` client="${logSafe(url.searchParams.get('client_id'))}"${r.ok ? '' : ` error="${logSafe(r.error)}"`}`;
    },
    authorizeStatus: ({ res, url }) => sendJson(res, 200, authorizationOutcome(url.searchParams.get('id') || '')),
    token: async ({ req, res }) => {
      const raw = await readBody(req);
      const form = String(req.headers['content-type']).includes('application/json')
        ? new URLSearchParams(JSON.parse(raw || '{}'))
        : new URLSearchParams(raw);
      const r = exchangeToken(form, req.headers.authorization);
      sendJson(res, r.status, r.body);
      return ` grant=${logSafe(form.get('grant_type'))}${oauthErrorDetail(r.body)}`;
    },
    // Files for slack_send_message (images, videos, PDFs, text): the client uploads the bytes here (POST, or PUT as
    // `curl -T` sends), then passes the upload_id. The file streams to disk, never into memory.
    uploads: async ({ req, res, url, caller }) => {
      if (!caller.scopes.includes('send')) {
        sendJson(res, 403, { error: 'This connection cannot send messages, so it cannot upload files.' });
        return;
      }
      const r = await storeUploadStream(caller.name, req, url.searchParams.get('filename'));
      if (!r.ok) {
        sendJson(res, r.status, { error: r.error });
        return;
      }
      sendJson(res, 201, {
        upload_id: r.upload.id,
        filename: r.upload.filename,
        kind: r.upload.kind,
        bytes: r.upload.size,
        expires_in: UPLOAD_TTL_SEC,
      });
    },
    // Answered at once, since GitLab stops calling a webhook that keeps failing; the work goes on after
    gitlabWebhook: ({ res, body }) => {
      gitlab?.receive(JSON.parse(body));
      res.writeHead(200).end();
    },
    // Stateless server: no session to stream to (GET) or to end (DELETE), so only POST
    mcp: async ({ req, res, caller }) => {
      // Sending needs the `send` scope; clients with sendApproval "slack" only draft, an owner sends
      /** @type {any[]} */
      const owner =
        slackTools && caller.scopes.includes('send')
          ? slackTools.send({
              approve:
                caller.sendApproval === 'slack'
                  ? (target, text, attachment) => requestSendApproval(slack, caller.name, target, text, attachment)
                  : undefined,
              takeAttachment: (id) => {
                const u = takeUpload(id, caller.name);
                if (!u) return null;
                const { path, size, filename, mimeType, kind } = u;
                return { path, size, filename, mimeType, kind, release: () => deleteUploadFile(path) };
              },
              uploadHint: uploadHint(uploadBase, caller.name),
            })
          : [];
      // Changing what Fenix analyses is for connections that act without Slack approval (Claude Code,
      // which asks its user before each tool call); clients that only draft never get it
      if (caller.scopes.includes('send') && caller.sendApproval === 'none') {
        owner.push(createIgnoreHostsTool(() => caller.name));
      }
      const server = buildMcpServer({ readOnly: slackTools?.readOnly, owner, caller });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    },
  };

  const http = createServer(async (req, res) => {
    // A request target that is no path ("//") is answered too, not left to fail outside the try below
    const target = req.url || '/';
    const url = new URL(URL.canParse(target, 'http://localhost') ? target : '/', 'http://localhost');
    const { pathname } = url;
    const started = Date.now();
    /** Extra detail for the request log (client id, error code); never tokens or the query string. */
    let detail = '';
    res.on('finish', () => {
      if (QUIET_PATHS.has(pathname)) return;
      logger.info(
        `MCP ${req.method} ${logSafe(pathname)} ${res.statusCode} ${Date.now() - started}ms ua="${logSafe(req.headers['user-agent'])}"${detail}`,
      );
    });
    try {
      const route = MCP_ROUTES.find(
        (r) =>
          (oauth || !r.oauth) &&
          (r.auth !== 'gitlab' || (gitlab && webhookToken())) &&
          r.paths(path).includes(pathname),
      );
      if (!route) {
        res.writeHead(404).end();
        return;
      }
      /** @type {import('./clients.js').McpCaller | null} */
      let caller = null;
      let body = '';
      if (route.auth === 'mcp') {
        caller = identifyCaller(req.headers.authorization || '', token, oauth);
        if (!caller) {
          res.writeHead(401, { 'WWW-Authenticate': challenge }).end();
          return;
        }
        detail = ` client=${caller.name}`;
      }
      if (route.auth === 'gitlab') {
        body = await readBody(req, MAX_WEBHOOK_BYTES);
        if (!isSigned(req.headers, body, webhookToken())) {
          res.writeHead(401).end();
          return;
        }
      }
      if (route.methods && !route.methods.includes(req.method ?? '')) {
        res.writeHead(405, { Allow: route.methods.join(', ') }).end();
        return;
      }
      detail += (await handlers[route.name]({ req, res, url, caller: /** @type {any} */ (caller), body })) ?? '';
    } catch (e) {
      logger.error(`MCP request ${req.method} ${logSafe(pathname)} failed: ${logSafe(errorText(e))}`);
      if (res.headersSent) return;
      if (e instanceof BodyTooLarge)
        sendJson(res, 413, { error: 'invalid_request', error_description: 'body too large' });
      else sendJson(res, 400, { error: 'invalid_request' });
    }
  });
  // The bind address may not exist yet at boot (Docker creates its bridge after Fenix starts);
  // retry instead of letting the error take down the Slack bot.
  http.on('error', (/** @type {NodeJS.ErrnoException} */ e) => {
    logger.error(
      `MCP server could not listen on ${host}:${port} (${e.code || errorText(e)}); retrying in ${RETRY_SEC} s`,
    );
    setTimeout(() => http.listen(port, host), RETRY_SEC * 1000).unref();
  });
  http.on('listening', () =>
    logger.info(
      `MCP server listening on http://${host}:${port}${path}${oauth ? ` (OAuth sign-in for ${publicUrl})` : ''}`,
    ),
  );
  http.listen(port, host);
  return http;
}
