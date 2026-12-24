import assert from 'node:assert';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, describe, it, mock } from 'node:test';

const key = randomBytes(32);
process.env.FENIX_MCP_TOKEN = 'test-mcp-token';
process.env.GITLAB_WEBHOOK_TOKEN = `whsec_${key.toString('base64')}`;
const { config } = await import('../../config.js');
const { startMcpServer } = await import('../../mcp/server.js');

const quietLogger = { info: () => {}, error: () => {} };

/** @param {any} gitlab @returns {Promise<{ url: string, close: () => Promise<unknown> }>} */
async function serve(gitlab) {
  config.mcp = /** @type {any} */ ({ enabled: true, host: '127.0.0.1', port: 0, path: '/mcp' });
  const http = /** @type {import('node:http').Server} */ (startMcpServer(quietLogger, undefined, gitlab));
  await new Promise((resolve) => http.once('listening', () => resolve(null)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (http.address());
  return { url: `http://127.0.0.1:${port}/webhooks/gitlab`, close: () => new Promise((r) => http.close(r)) };
}

const send = (url, body, signedBody = body) => {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', key).update(`m1.${timestamp}.${signedBody}`).digest('base64');
  return fetch(url, {
    method: 'POST',
    body,
    headers: { 'webhook-id': 'm1', 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}` },
  });
};

describe('POST /webhooks/gitlab', () => {
  const receive = mock.fn();
  /** @type {Awaited<ReturnType<typeof serve>>} */
  let server;
  before(async () => {
    server = await serve({ receive });
  });
  after(() => server.close());

  it('hands on a signed delivery, also one over the limit of the other routes', async () => {
    const body = JSON.stringify({ object_kind: 'pipeline', filler: 'x'.repeat(200_000) });
    assert.strictEqual((await send(server.url, body)).status, 200);
    assert.strictEqual(receive.mock.calls[0].arguments[0].object_kind, 'pipeline');
  });

  it('refuses one that is not signed, was changed, or only has the MCP token', async () => {
    const count = receive.mock.callCount();
    assert.strictEqual((await fetch(server.url, { method: 'POST', body: '{}' })).status, 401);
    assert.strictEqual((await send(server.url, '{"a":1}', '{"a":2}')).status, 401);
    const bearer = { Authorization: 'Bearer test-mcp-token' };
    assert.strictEqual((await fetch(server.url, { method: 'POST', body: '{}', headers: bearer })).status, 401);
    assert.strictEqual(receive.mock.callCount(), count);
  });

  it('does not exist while Fenix tells nobody about pipelines', async () => {
    const off = await serve(null);
    assert.strictEqual((await send(off.url, '{}')).status, 404);
    await off.close();
  });
});
