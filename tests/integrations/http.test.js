import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { serviceClient } from '../../integrations/http.js';

describe('serviceClient', () => {
  it('refuses before any request when the base or the token is missing', async () => {
    const fetch = mock.method(globalThis, 'fetch', async () => new Response('{}'));
    try {
      const noBase = serviceClient({ service: 'Demo', base: null, getToken: () => 't', configHint: 'demo.url' });
      assert.throws(() => noBase('/x'), /Demo not configured \(demo\.url in fenix\.config\.json\)/);
      const noToken = serviceClient({ service: 'Demo', base: 'https://demo', getToken: () => null, configHint: 'x' });
      assert.throws(() => noToken('/x'), /Demo authentication not configured/);
      assert.strictEqual(fetch.mock.callCount(), 0);
    } finally {
      fetch.mock.restore();
    }
  });

  it('adds the auth header to the caller’s headers and reports errors the same way', async () => {
    const fetch = mock.method(globalThis, 'fetch', async () => new Response('nope', { status: 503 }));
    try {
      const request = serviceClient({
        service: 'Demo',
        base: 'https://demo/api',
        getToken: () => 'secret',
        configHint: 'x',
        auth: (t) => ({ 'PRIVATE-TOKEN': t }),
      });
      await assert.rejects(
        request('/items', { headers: { Accept: 'application/json' } }),
        /Demo API error \(HTTP 503\)/,
      );
      const [url, init] = /** @type {any[]} */ (fetch.mock.calls[0].arguments);
      assert.strictEqual(url, 'https://demo/api/items');
      assert.deepStrictEqual(init.headers, { 'PRIVATE-TOKEN': 'secret', Accept: 'application/json' });
    } finally {
      fetch.mock.restore();
    }
  });

  it('releases the body of an error response, and names the service when there is no response at all', async () => {
    const response = new Response('nope', { status: 500 });
    const fetch = mock.method(globalThis, 'fetch', async () => response);
    try {
      const request = serviceClient({ service: 'Demo', base: 'https://demo', getToken: () => 't', configHint: 'x' });
      await assert.rejects(request('/a'), /Demo API error \(HTTP 500\)/);
      assert.strictEqual(response.bodyUsed, true, 'cancelled, not left open');
      fetch.mock.mockImplementation(async () => {
        throw new Error('getaddrinfo ENOTFOUND demo');
      });
      await assert.rejects(request('/b'), /^Error: Demo API not reachable \(getaddrinfo ENOTFOUND demo\)$/);
    } finally {
      fetch.mock.restore();
    }
  });
});
