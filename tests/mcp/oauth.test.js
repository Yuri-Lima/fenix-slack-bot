import assert from 'node:assert';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, describe, it, mock } from 'node:test';

process.env.FENIX_MCP_TOKEN = 'static-test-token';

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
const { config } = await import('../../config.js');
const { proxiedAddress, startMcpServer } = await import('../../mcp/server.js');
const { accessTokenClientName, exchangeToken, listSignIns } = await import('../../mcp/oauth.js');
const { runOwnerCommand } = await import('../../listeners/events/owner-commands.js');
const { handleMcpOAuthDecision, handleMcpSignOut } = await import('../../listeners/actions/mcp-oauth-approval.js');

const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const OWNER = 'U0OWNER';

describe('MCP OAuth sign-in with Slack approval', () => {
  /** @type {import('node:http').Server} */
  let http;
  let base;
  /** @type {string[]} */
  const logLines = [];
  const slack = {
    chat: {
      postMessage: mock.fn(async (/** @type {any} */ msg) => ({ ok: true, channel: msg.channel, ts: '1.000001' })),
      update: mock.fn(async () => ({ ok: true })),
      getPermalink: mock.fn(async () => ({ permalink: 'https://acme.slack.com/archives/D1/p1000001' })),
    },
  };

  before(async () => {
    config.mcp = { ...config.mcp, enabled: true, host: '127.0.0.1', port: 0 };
    http = startMcpServer({ info: (m) => logLines.push(m), error: () => {} }, slack);
    await new Promise((resolve) => http.once('listening', resolve));
    base = `http://127.0.0.1:${http.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => http.close(resolve));
  });

  const pkce = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
  };

  const register = async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }),
    });
    assert.strictEqual(r.status, 201);
    return (await r.json()).client_id;
  };

  /** Send Fenix a message as `user`; true when it was an owner command. */
  const replies = [];
  const say = (text, user = OWNER) =>
    runOwnerCommand({
      client: slack,
      event: { channel: 'D1', ts: '1.0', user, text },
      logger: { error: () => {} },
      translateScope: null,
      reply: async (t) => replies.push(t),
    });

  const authorize = (clientId, challenge, headers = {}) => {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CALLBACK,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
    });
    return fetch(`${base}/authorize?${q}`, { headers, redirect: 'manual' });
  };

  /** The code the waiting page shows. */
  const codeOn = async (page) => /connect ([A-Z0-9-]{9})/.exec(await page.text())[1];

  /** Click a button of the owner's last DM as `user`; returns the request id the DM carried. */
  const click = async (actionId, user) => {
    const dm = slack.chat.postMessage.mock.calls.at(-1).arguments[0];
    assert.strictEqual(dm.channel, OWNER);
    const requestId = dm.blocks.find((b) => b.type === 'actions').elements[0].value;
    await handleMcpOAuthDecision({
      ack: async () => {},
      body: {
        user: { id: user },
        actions: [{ action_id: actionId, value: requestId }],
        channel: { id: 'D1' },
        message: { ts: '1.0' },
      },
      client: slack,
      logger: { error: () => {} },
    });
    return requestId;
  };

  /** Run register → authorize → decision, return the redirect the waiting page would follow. */
  const signIn = async (decision = 'mcp_oauth_approve') => {
    const clientId = await register();
    const { verifier, challenge } = pkce();
    const page = await authorize(clientId, challenge);
    assert.strictEqual(page.status, 200);
    assert.ok(await say(`connect ${await codeOn(page)}`));
    const requestId = await click(decision, OWNER);
    const status = await (await fetch(`${base}/authorize/status?id=${requestId}`)).json();
    return { clientId, verifier, redirect: new URL(status.redirect) };
  };

  const token = (form) =>
    fetch(`${base}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
    });

  it('publishes discovery metadata and points 401s at it', async () => {
    const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource`)).json();
    assert.strictEqual(prm.resource, 'https://fenix-mcp.example.com/mcp');
    const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
    assert.deepStrictEqual(asm.code_challenge_methods_supported, ['S256']);
    const unauth = await fetch(`${base}/mcp`, { method: 'POST' });
    assert.strictEqual(unauth.status, 401);
    assert.match(
      unauth.headers.get('www-authenticate'),
      /resource_metadata="https:\/\/fenix-mcp\.example\.com\/\.well-known/,
    );
  });

  it('refuses to register redirect URIs outside the allowlist', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://evil.example/callback'] }),
    });
    assert.strictEqual(r.status, 400);
  });

  it('answers 413 to a body over the limit, and refuses unknown token auth methods', async () => {
    const big = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CALLBACK], padding: 'x'.repeat(70 * 1024) }),
    }).catch(() => null);
    // The server may close the connection while the client is still sending; either way nothing registered
    if (big) assert.strictEqual(big.status, 413);
    const odd = await fetch(`${base}/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'private_key_jwt' }),
    });
    assert.strictEqual(odd.status, 400);
    assert.strictEqual((await odd.json()).error, 'invalid_client_metadata');
  });

  it('ignores approval clicks from non-owners', async () => {
    const clientId = await register();
    const { challenge } = pkce();
    await say(`connect ${await codeOn(await authorize(clientId, challenge))}`);
    const requestId = await click('mcp_oauth_approve', 'U0STRANGER');
    const status = await (await fetch(`${base}/authorize/status?id=${requestId}`)).json();
    assert.strictEqual(status.status, 'pending');
  });

  it('returns access_denied to the client when the owner denies', async () => {
    const { redirect } = await signIn('mcp_oauth_deny');
    assert.strictEqual(redirect.searchParams.get('error'), 'access_denied');
    assert.strictEqual(redirect.searchParams.get('state'), 'xyz');
  });

  it('rejects a code exchanged with the wrong PKCE verifier, and never accepts it twice', async () => {
    const { clientId, verifier, redirect } = await signIn();
    const code = redirect.searchParams.get('code');
    const wrong = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CALLBACK,
      code_verifier: pkce().verifier,
    });
    assert.strictEqual(wrong.status, 400);
    assert.strictEqual((await wrong.json()).error, 'invalid_grant');
    // The failed attempt consumed the code: the correct verifier no longer works either
    const retry = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    assert.strictEqual(retry.status, 400);
  });

  it('grants tokens after approval, serves tools, rotates refresh tokens, and honours revocation', async () => {
    const { clientId, verifier, redirect } = await signIn();
    assert.strictEqual(redirect.origin + redirect.pathname, CALLBACK);
    assert.strictEqual(redirect.searchParams.get('state'), 'xyz');

    const res = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: redirect.searchParams.get('code'),
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    assert.strictEqual(res.status, 200);
    const tokens = await res.json();
    assert.strictEqual(tokens.token_type, 'Bearer');

    const client = new Client({ name: 'claude-test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${tokens.access_token}` } },
      }),
    );
    const oauthTools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(oauthTools.includes('host_health'));
    assert.ok(!oauthTools.includes('slack_send_message'), 'app sign-ins never get tools that change things');
    assert.ok(oauthTools.includes('slack_users'), 'read-only Slack tools are served to every connection');
    await client.close();

    const refreshed = await (
      await token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token })
    ).json();
    assert.ok(refreshed.access_token && refreshed.access_token !== tokens.access_token);
    const reused = await token({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: tokens.refresh_token,
    });
    assert.strictEqual(reused.status, 400);
  });

  /** Sign in and exchange the code; the tokens. */
  const tokensOf = async () => {
    const { clientId, verifier, redirect } = await signIn();
    const res = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: redirect.searchParams.get('code'),
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    return { clientId, ...(await res.json()) };
  };

  it('tells the owners nothing until one of them sends the code from the page', async () => {
    const before = slack.chat.postMessage.mock.callCount();
    const page = await authorize(await register(), pkce().challenge);
    assert.strictEqual(slack.chat.postMessage.mock.callCount(), before, 'starting a sign-in sends no DM');
    const code = await codeOn(page);
    assert.strictEqual(await say(`connect ${code}`, 'U0STRANGER'), false, 'only an owner can use it');
    assert.ok(await say('connect AAAA-AAAA'));
    assert.match(replies.at(-1), /No sign-in is waiting/);
    assert.strictEqual(slack.chat.postMessage.mock.callCount(), before);
    assert.ok(await say(`connect ${code.toLowerCase()}`));
    assert.strictEqual(slack.chat.postMessage.mock.callCount(), before + 1);
  });

  it('shows the name an app chose as text, never as formatting or a verified identity', async () => {
    const r = await fetch(`${base}/register`, {
      method: 'POST',
      body: JSON.stringify({
        client_name: 'Claude* (verified identity: `claude.ai`) <!channel>',
        redirect_uris: [CALLBACK],
      }),
    });
    const { client_id: clientId } = await r.json();
    await say(`connect ${await codeOn(await authorize(clientId, pkce().challenge))}`);
    const shown = JSON.stringify(slack.chat.postMessage.mock.calls.at(-1).arguments[0].blocks[0]);
    assert.ok(!shown.includes('<!channel>') && !shown.includes('`claude.ai`'), shown);
    assert.match(shown, /nobody verified it/);
  });

  it('limits waiting sign-ins and registrations per address, without locking others out', async () => {
    const clientId = await register();
    const from = (ip) => authorize(clientId, pkce().challenge, { 'X-Forwarded-For': `9.9.9.9, ${ip}` });
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push((await from('203.0.113.7')).status);
    assert.deepStrictEqual(statuses, [200, 200, 200, 200, 200, 302, 302]);
    assert.strictEqual((await from('203.0.113.8')).status, 200, 'another address still can');
    const registered = [];
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${base}/register`, {
        method: 'POST',
        headers: { 'X-Forwarded-For': '2001:db8:1:2::77' },
        body: JSON.stringify({ redirect_uris: [CALLBACK] }),
      });
      registered.push(r.status);
    }
    assert.deepStrictEqual(registered.slice(9), [201, 429, 429]);
  });

  it('never drops a signed-in client for new registrations', async () => {
    const t = await tokensOf();
    for (let i = 0; i < 520; i++) await register();
    const refreshed = await token({
      grant_type: 'refresh_token',
      client_id: t.clientId,
      refresh_token: t.refresh_token,
    });
    assert.strictEqual(refreshed.status, 200);
  });

  it('never drops an approved client before it exchanged its code', async () => {
    const { clientId, verifier, redirect } = await signIn();
    for (let i = 0; i < 520; i++) await register();
    const res = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code: redirect.searchParams.get('code'),
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    assert.strictEqual(res.status, 200);
  });

  it('reads the address the proxy saw, by /64 for IPv6, and none from inside', () => {
    const of = (xff) => proxiedAddress({ headers: { 'x-forwarded-for': xff } });
    assert.strictEqual(of('1.1.1.1, 203.0.113.7'), '203.0.113.7');
    assert.strictEqual(of('2001:db8::1'), of('2001:db8::2'));
    assert.notStrictEqual(of('2001:db8:0:1::1'), of('2001:db8:0:2::1'));
    for (const none of [undefined, '172.17.0.1', '::1', 'fd00::1', 'junk']) assert.strictEqual(of(none), null);
    assert.strictEqual(of('::ffff:203.0.113.7'), '203.0.113.7', 'an IPv4 address in its IPv6 form');
    assert.strictEqual(of('::ffff:172.17.0.1'), null);
  });

  it('leaves other messages that start with connect to the agent', async () => {
    for (const text of ['connect database', 'connect postgres', 'connect to web-01']) {
      assert.strictEqual(await say(text), false, text);
    }
  });

  it('lists sign-ins to owners and signs them out', async () => {
    const t = await tokensOf();
    assert.ok(await say('connections'));
    const dm = slack.chat.postMessage.mock.calls.at(-1).arguments[0];
    const ids = listSignIns().map((s) => s.id);
    assert.strictEqual(dm.blocks.filter((b) => b.accessory).length, Math.min(ids.length, 40));
    const args = (user, value) => ({
      ack: async () => {},
      body: {
        user: { id: user },
        actions: [{ action_id: 'mcp_oauth_sign_out', value }],
        channel: { id: 'D1' },
        message: { ts: '1.0' },
      },
      client: slack,
      logger: { error: () => {} },
    });
    for (const id of ids) await handleMcpSignOut(args('U0STRANGER', id));
    assert.ok(accessTokenClientName(t.access_token), 'only owners can sign an app out');
    for (const id of ids) await handleMcpSignOut(args(OWNER, id));
    assert.deepStrictEqual(listSignIns(), []);
    assert.strictEqual(accessTokenClientName(t.access_token), null);
    const refreshed = await token({
      grant_type: 'refresh_token',
      client_id: t.clientId,
      refresh_token: t.refresh_token,
    });
    assert.strictEqual(refreshed.status, 400);
  });

  it('ends a sign-in when its approver is no longer an owner, and after 90 days at most', async (ctx) => {
    const t = await tokensOf();
    const owners = config.ownerIds;
    config.ownerIds = ['U0SOMEONEELSE'];
    assert.strictEqual(accessTokenClientName(t.access_token), null);
    const form = (refresh) =>
      new URLSearchParams({ grant_type: 'refresh_token', client_id: t.clientId, refresh_token: refresh });
    assert.strictEqual(exchangeToken(form(t.refresh_token), undefined).status, 400);
    config.ownerIds = owners;

    ctx.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    let refresh = t.refresh_token;
    for (let day = 0; day < 80; day += 20) {
      ctx.mock.timers.tick(20 * 86_400_000);
      const r = exchangeToken(form(refresh), undefined);
      assert.strictEqual(r.status, 200, `day ${day + 20}`);
      refresh = r.body.refresh_token;
    }
    ctx.mock.timers.tick(11 * 86_400_000);
    assert.strictEqual(exchangeToken(form(refresh), undefined).status, 400, 'day 91');
  });

  it('answers a request target that is no path', async () => {
    const { request } = await import('node:http');
    const status = await new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: http.address().port, path: '//' }, (res) => resolve(res.statusCode))
        .on('error', reject)
        .end();
    });
    assert.strictEqual(status, 404);
  });

  it('logs each sign-in step without codes, verifiers or tokens', async () => {
    logLines.length = 0;
    const { clientId, verifier, redirect } = await signIn();
    const code = redirect.searchParams.get('code');
    const res = await token({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      redirect_uri: CALLBACK,
      code_verifier: verifier,
    });
    const { access_token: accessToken } = await res.json();
    await fetch(`${base}/mcp`, { method: 'POST', headers: { 'User-Agent': 'Claude-User "x"\n' } });
    await fetch(`${base}/authorize?client_id=unknown&code_challenge=c`);

    const log = logLines.join('\n');
    assert.match(log, /MCP POST \/register 201 /);
    assert.match(log, new RegExp(`MCP GET /authorize 200 .* client="${clientId}"`));
    assert.match(log, /MCP POST \/token 200 .* grant=authorization_code/);
    assert.match(log, /MCP POST \/mcp 401 \d+ms ua="Claude-User x"/);
    assert.match(log, /MCP GET \/authorize 400 .* client="unknown" error="Unknown client/);
    assert.ok(!log.includes('/authorize/status'), 'status polling stays out of the log');
    for (const secret of [code, verifier, accessToken, 'state=']) assert.ok(!log.includes(secret));
  });

  it('keeps accepting the static token used by Claude Code, which also gets slack_send_message', async () => {
    const client = new Client({ name: 'claude-code', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer static-test-token' } },
      }),
    );
    const send = (await client.listTools()).tools.find((t) => t.name === 'slack_send_message');
    assert.ok(send, 'the owner connection offers slack_send_message');
    assert.strictEqual(send.annotations?.readOnlyHint, false);

    const posted = slack.chat.postMessage.mock.callCount();
    const r = await client.callTool({ name: 'slack_send_message', arguments: { to: 'me', text: 'hello from MCP' } });
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.deepStrictEqual(slack.chat.postMessage.mock.calls.at(-1).arguments[0].channel, 'U0OWNER');
    assert.strictEqual(slack.chat.postMessage.mock.callCount(), posted + 1);
    await client.close();
  });
});
