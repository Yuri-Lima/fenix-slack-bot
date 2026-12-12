import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  checkedLookup,
  checkLink,
  fetchPage,
  isPublicAddress,
  listedSites,
  MAX_PAGE_BYTES,
  MAX_REDIRECTS,
  siteListed,
} from '../../integrations/web-page.js';

const SITES = ['docs.example.com'];

/**
 * A request function that answers from `routes` (by URL) and records what it was asked.
 * @param {Record<string, { status?: number, headers?: Record<string, string>, body?: string | Buffer }>} routes
 */
function fakeRequest(routes) {
  /** @type {{ url: string, options: any }[]} */
  const calls = [];
  const request = (/** @type {URL} */ url, /** @type {any} */ options) => {
    calls.push({ url: url.href, options });
    const req = Object.assign(new EventEmitter(), {
      end: () =>
        setImmediate(() => {
          const route = routes[url.href];
          if (!route) return req.emit('error', Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }));
          const res = Object.assign(Readable.from(route.body === undefined ? [] : [Buffer.from(route.body)]), {
            statusCode: route.status ?? 200,
            headers: route.headers ?? { 'content-type': 'text/html; charset=utf-8' },
          });
          req.emit('response', res);
        }),
    });
    return req;
  };
  return { request: /** @type {any} */ (request), calls };
}

/** @param {Record<string, any>} routes */
const via = (routes) => {
  const fake = fakeRequest(routes);
  return { fake, options: { sites: SITES, request: fake.request, lookup: checkedLookup() } };
};

describe('isPublicAddress', () => {
  it('refuses private, loopback, link-local, shared and mapped addresses', () => {
    for (const ip of [
      '10.1.2.3',
      '127.0.0.1',
      '169.254.169.254',
      '172.17.0.1',
      '192.168.1.1',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      '::127.0.0.1',
      '::ffff:0:7f00:1',
      'fe80::1',
      'fec0::1',
      'fd00::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '2002:7f00:1::',
      '64:ff9b::a00:1',
      'not an ip',
    ]) {
      assert.strictEqual(isPublicAddress(ip), false, ip);
    }
  });

  it('lets public addresses through', () => {
    for (const ip of ['93.184.216.34', '1.1.1.1', '::ffff:93.184.216.34', '2606:4700:4700::1111'])
      assert.strictEqual(isPublicAddress(ip), true, ip);
  });
});

describe('siteListed / checkLink', () => {
  it('reads a listed site and its subdomains, never a look-alike or an IP address', () => {
    const sites = listedSites(['*.Docs.Example.com.', 'status.example.org']);
    assert.deepStrictEqual(sites, ['docs.example.com', 'status.example.org']);
    assert.ok(siteListed('docs.example.com', sites));
    assert.ok(siteListed('eu.docs.example.com', sites));
    assert.ok(!siteListed('docs.example.com.evil.net', sites));
    assert.ok(!siteListed('evildocs.example.com', sites));
    assert.ok(!siteListed('example.com', sites));
    assert.ok(!siteListed('127.0.0.1', ['127.0.0.1']));
    assert.ok(!siteListed('[::1]', ['[::1]']));
  });

  it('refuses http, other ports, user names in links and unlisted sites', () => {
    assert.strictEqual(checkLink('https://docs.example.com/a#part', SITES).href, 'https://docs.example.com/a');
    assert.throws(() => checkLink('http://docs.example.com/a', SITES), /only https/);
    assert.throws(() => checkLink('https://docs.example.com:8443/a', SITES), /standard https port/);
    assert.throws(() => checkLink('https://me:pw@docs.example.com/a', SITES), /user name or password/);
    assert.throws(() => checkLink('https://evil.example/a', SITES), /evil\.example is not on the list/);
    assert.throws(() => checkLink('not a link', SITES), /not a valid link/);
  });
});

describe('checkedLookup', () => {
  /** @param {string[]} addresses */
  const resolving = (addresses) =>
    /** @type {any} */ (
      (/** @type {string} */ _host, /** @type {any} */ _options, /** @type {Function} */ callback) =>
        callback(
          null,
          addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
        )
    );
  /** @param {any} lookup @param {any} options */
  const run = (lookup, options) =>
    new Promise((resolve) => lookup('docs.example.com', options, (/** @type {any[]} */ ...args) => resolve(args)));

  it('connects to the address it checked', async () => {
    const lookup = checkedLookup(resolving(['93.184.216.34']));
    assert.deepStrictEqual(await run(lookup, {}), [null, '93.184.216.34', 4]);
    assert.deepStrictEqual(await run(lookup, { all: true }), [null, [{ address: '93.184.216.34', family: 4 }]]);
  });

  it('refuses a name with any address inside a private network', async () => {
    const [err] = /** @type {any[]} */ (await run(checkedLookup(resolving(['93.184.216.34', '10.0.0.5'])), {}));
    assert.match(err.message, /points inside a private network/);
  });
});

describe('fetchPage', () => {
  it('reads a page with no cookies or tokens, through the checked lookup', async () => {
    const { fake, options } = via({ 'https://docs.example.com/guide': { body: '<p>Hello</p>' } });
    const page = await fetchPage('https://docs.example.com/guide', options);
    assert.deepStrictEqual(page, {
      url: 'https://docs.example.com/guide',
      type: 'text/html',
      body: '<p>Hello</p>',
      cut: false,
    });
    const sent = fake.calls[0].options;
    assert.strictEqual(sent.lookup, options.lookup);
    assert.strictEqual(sent.agent, false);
    assert.deepStrictEqual(
      Object.keys(sent.headers).filter((h) => /auth|cookie/i.test(h)),
      [],
    );
  });

  it('checks every redirect like the link itself', async () => {
    const moved = (/** @type {string} */ location) => ({ status: 302, headers: { location } });
    const ok = via({
      'https://docs.example.com/old': moved('/new'),
      'https://docs.example.com/new': { body: 'new', headers: { 'content-type': 'text/plain' } },
    });
    assert.strictEqual(
      (await fetchPage('https://docs.example.com/old', ok.options)).url,
      'https://docs.example.com/new',
    );

    for (const [location, why] of [
      ['https://evil.example/x', /redirects elsewhere: evil\.example is not on the list/],
      ['http://docs.example.com/x', /redirects elsewhere: only https/],
      ['https://docs.example.com:8787/mcp', /redirects elsewhere: only the standard https port/],
    ]) {
      const bad = via({ 'https://docs.example.com/old': moved(/** @type {string} */ (location)) });
      await assert.rejects(fetchPage('https://docs.example.com/old', bad.options), why);
      assert.strictEqual(bad.fake.calls.length, 1);
    }
  });

  it(`gives up after ${MAX_REDIRECTS} redirects`, async () => {
    const loop = via({ 'https://docs.example.com/a': { status: 301, headers: { location: '/a' } } });
    await assert.rejects(fetchPage('https://docs.example.com/a', loop.options), /redirects more than 3 times/);
    assert.strictEqual(loop.fake.calls.length, MAX_REDIRECTS + 1);
  });

  it('refuses errors, other types, binary text and unknown packing', async () => {
    const cases = [
      [{ status: 404 }, /answered HTTP 404/],
      [{ headers: { 'content-type': 'application/pdf' }, body: '%PDF-' }, /application\/pdf, not a web page/],
      [{ headers: {} }, /of no stated type/],
      [{ headers: { 'content-type': 'text/plain' }, body: 'a\0b' }, /not text/],
      [{ headers: { 'content-type': 'text/html', 'content-encoding': 'zstd' }, body: 'x' }, /packed as zstd/],
    ];
    for (const [route, why] of cases) {
      const { options } = via({ 'https://docs.example.com/x': route });
      await assert.rejects(fetchPage('https://docs.example.com/x', options), /** @type {RegExp} */ (why));
    }
    const { options } = via({});
    await assert.rejects(fetchPage('https://docs.example.com/x', options), /could not be reached \(ECONNREFUSED\)/);
  });

  it('unpacks gzip, decodes the charset, and stops at the size limit', async () => {
    const big = 'a'.repeat(MAX_PAGE_BYTES * 3);
    const { options } = via({
      'https://docs.example.com/zip': {
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        body: gzipSync('grüß'),
      },
      'https://docs.example.com/latin': {
        headers: { 'content-type': 'text/plain; charset=ISO-8859-1' },
        body: Buffer.from([0x67, 0x72, 0xfc, 0xdf]),
      },
      'https://docs.example.com/bomb': {
        headers: { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
        body: gzipSync(big),
      },
    });
    assert.strictEqual((await fetchPage('https://docs.example.com/zip', options)).body, 'grüß');
    assert.strictEqual((await fetchPage('https://docs.example.com/latin', options)).body, 'grüß');
    const bomb = await fetchPage('https://docs.example.com/bomb', options);
    assert.strictEqual(bomb.cut, true);
    assert.strictEqual(bomb.body.length, MAX_PAGE_BYTES);
  });
});
