import { lookup as dnsLookup } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { config } from '../config.js';
import { errorText } from '../utils/helpers.js';

// The one way Fenix downloads a web page: only https on the standard port, only from the sites listed in
// fenix.config.json (`web.sites`, a site and its subdomains), never to an address inside a private network (every name
// is resolved by checkedLookup(), which refuses such addresses, and the connection goes to exactly the address it
// checked), every redirect checked the same way, no cookies and none of Fenix's tokens, text types only, at most
// MAX_PAGE_BYTES once unpacked, within PAGE_TIMEOUT_MS. Nothing on the page runs: utils/html-text.js turns it into
// text, and utils/web-context.js decides what reaches a model.

/** Bytes of a page that are read, once unpacked; the rest is left out. */
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
/** How long one page may take, redirects included. */
const PAGE_TIMEOUT_MS = 10_000;
/** Redirects followed before a page is given up. */
export const MAX_REDIRECTS = 3;
/** Media types that are read; anything else (images, PDFs, downloads) is refused. */
const TEXT_TYPES = new Set([
  'text/html',
  'application/xhtml+xml',
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'application/json',
]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** What every request sends: a plain client name, no cookies, no tokens. */
const HEADERS = {
  'User-Agent': 'Fenix link reader',
  Accept: 'text/html, text/plain;q=0.9, text/markdown;q=0.9, application/json;q=0.8',
  'Accept-Encoding': 'gzip, deflate, br',
  'Accept-Language': 'en',
};

/**
 * An error whose message says, for the person who linked a page, why it was not read.
 * @param {string} why
 * @returns {Error}
 */
const refused = (why) => Object.assign(new Error(why), { code: 'ERR_FENIX' });

/** Addresses that are not on the public internet: private, loopback, link-local, shared, reserved, documentation. */
const NOT_PUBLIC = new BlockList();
for (const [net, prefix] of /** @type {[string, number][]} */ ([
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
])) {
  NOT_PUBLIC.addSubnet(net, prefix, 'ipv4');
}
// IPv6: unspecified, loopback and IPv4-compatible (::/96), the old IPv4-translated form, NAT64, discard, IETF and 6to4
// (which carry IPv4 addresses), documentation, unique local, link-local, the deprecated site-local, multicast. IPv4-mapped addresses
// (::ffff:a.b.c.d) are checked by the IPv4 rules above.
for (const [net, prefix] of /** @type {[string, number][]} */ ([
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
])) {
  NOT_PUBLIC.addSubnet(net, prefix, 'ipv6');
}

/**
 * Whether an IP address is on the public internet.
 * @param {string} address
 * @returns {boolean}
 */
export function isPublicAddress(address) {
  const family = isIP(address);
  return family !== 0 && !NOT_PUBLIC.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * The sites Fenix reads, as written in `web.sites`: lower case, without a leading "*." or a trailing dot.
 * @param {string[]} [sites]
 * @returns {string[]}
 */
export function listedSites(sites = config.web.sites) {
  return sites.map((s) => s.trim().toLowerCase().replace(/^\*\./, '').replace(/\.$/, '')).filter(Boolean);
}

/**
 * Whether a host name is a listed site or one of its subdomains. IP addresses never are.
 * @param {string} hostname
 * @param {string[]} sites - from listedSites()
 * @returns {boolean}
 */
export function siteListed(hostname, sites) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return !isIP(host.replace(/^\[|\]$/g, '')) && sites.some((s) => host === s || host.endsWith(`.${s}`));
}

/**
 * A link Fenix may read, or an error that says why not: https, the standard port, no user name or password in it,
 * a listed site.
 * @param {string} link
 * @param {string[]} sites - from listedSites()
 * @returns {URL}
 */
export function checkLink(link, sites) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(link);
  } catch {
    throw new Error('it is not a valid link');
  }
  if (url.protocol !== 'https:') throw new Error('only https links are read');
  if (url.username || url.password) throw new Error('links with a user name or password in them are not read');
  if (url.port) throw new Error('only the standard https port is read');
  if (!siteListed(url.hostname, sites)) throw new Error(`${url.hostname} is not on the list of sites Fenix reads`);
  url.hash = '';
  return url;
}

/**
 * @callback Resolve - dns.lookup with { all: true }
 * @param {string} hostname
 * @param {{ all: true, family?: number }} options
 * @param {(err: NodeJS.ErrnoException | null, addresses: { address: string, family: number }[]) => void} callback
 * @returns {void}
 */

/**
 * A `lookup` for a connection that resolves the name once and refuses it when any of its addresses is not public,
 * so the connection goes to exactly the address that was checked (no second lookup that could answer differently).
 * @param {Resolve} [resolve]
 * @returns {(hostname: string, options: any, callback: (...args: any[]) => void) => void}
 */
export function checkedLookup(resolve = /** @type {Resolve} */ (/** @type {unknown} */ (dnsLookup))) {
  return (hostname, options, callback) => {
    resolve(hostname, { all: true, family: options?.family || 0 }, (err, addresses) => {
      if (err) return callback(err);
      if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address))) {
        return callback(refused(`${hostname} points inside a private network`));
      }
      if (options?.all) return callback(null, addresses);
      return callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/**
 * The page's media type and charset from its Content-Type.
 * @param {string | undefined} header
 * @returns {{ type: string, charset: string }}
 */
function contentType(header = '') {
  const [type, ...params] = header.split(';');
  const charset = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith('charset='));
  return { type: type.trim().toLowerCase(), charset: charset?.slice(8).replace(/"/g, '') || 'utf-8' };
}

/**
 * The stream that unpacks a response, null when it is not packed; an error for encodings Fenix does not read.
 * @param {string | undefined} encoding
 * @returns {import('node:stream').Transform | null}
 */
function unpacker(encoding = '') {
  const e = encoding.trim().toLowerCase();
  if (!e || e === 'identity') return null;
  if (e === 'gzip' || e === 'x-gzip') return createGunzip();
  if (e === 'deflate') return createInflate();
  if (e === 'br') return createBrotliDecompress();
  throw refused(`it is sent packed as ${e}, which Fenix does not read`);
}

/**
 * The response's body, unpacked, cut at MAX_PAGE_BYTES: once that much is read, the download stops.
 * @param {import('node:http').IncomingMessage} res
 * @param {AbortSignal} signal
 * @returns {Promise<{ data: Buffer, cut: boolean }>}
 */
async function readBody(res, signal) {
  /** @type {ReturnType<typeof unpacker>} */
  let unpack;
  try {
    unpack = unpacker(res.headers['content-encoding']);
  } catch (e) {
    res.destroy();
    throw e;
  }
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  let cut = false;
  /** @param {AsyncIterable<Buffer>} source */
  const collect = async (source) => {
    for await (const chunk of source) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= MAX_PAGE_BYTES) {
        cut = true;
        return;
      }
    }
  };
  try {
    if (unpack) await pipeline(res, unpack, collect, { signal });
    else await pipeline(res, collect, { signal });
  } catch (e) {
    // Stopping at the limit ends the pipeline early, which it reports as an abort
    if (!cut) throw e;
  }
  return { data: Buffer.concat(chunks).subarray(0, MAX_PAGE_BYTES), cut };
}

/**
 * One GET, the response as soon as its headers are in.
 * @param {URL} url
 * @param {{ request: typeof httpsRequest, lookup: ReturnType<typeof checkedLookup>, signal: AbortSignal }} via
 * @returns {Promise<import('node:http').IncomingMessage>}
 */
function get(url, { request, lookup, signal }) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', headers: HEADERS, lookup, signal, agent: false });
    req.on('response', resolve);
    req.on('error', reject);
    req.end();
  });
}

/**
 * Why a page could not be downloaded, in words for the person who linked it.
 * @param {unknown} e
 * @param {AbortSignal} signal
 * @returns {string}
 */
function failure(e, signal) {
  if (signal.aborted) return `the site took longer than ${PAGE_TIMEOUT_MS / 1000} seconds`;
  const code = /** @type {NodeJS.ErrnoException} */ (e)?.code ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'the site was not found';
  if (code === 'ERR_FENIX') return errorText(e);
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code)) return 'the site’s certificate is not valid';
  return `the site could not be reached (${code || errorText(e)})`;
}

/**
 * @typedef {Object} WebPage
 * @property {string} url - where the page was read, after redirects
 * @property {string} type - its media type, e.g. "text/html"
 * @property {string} body - its text, decoded
 * @property {boolean} cut - only its first MAX_PAGE_BYTES were read
 */

/**
 * Download a page from a listed site (checkLink()), following at most MAX_REDIRECTS redirects, each checked again.
 * Throws an error whose message says, for the person who linked it, why the page was not read.
 * @param {string} link
 * @param {{ sites?: string[], request?: typeof httpsRequest, lookup?: ReturnType<typeof checkedLookup> }} [via] - the
 *   sites from listedSites(), the request function and the lookup; tests pass their own
 * @returns {Promise<WebPage>}
 */
export async function fetchPage(
  link,
  { sites = listedSites(), request = httpsRequest, lookup = checkedLookup() } = {},
) {
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  let url = checkLink(link, sites);
  try {
    for (let hop = 0; ; hop++) {
      const res = await get(url, { request, lookup, signal });
      const status = res.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        res.destroy();
        if (hop === MAX_REDIRECTS) throw refused(`it redirects more than ${MAX_REDIRECTS} times`);
        const location = res.headers.location;
        if (!location) throw refused(`the site answered HTTP ${status} without saying where to`);
        try {
          url = checkLink(new URL(location, url).href, sites);
        } catch (e) {
          throw refused(`it redirects elsewhere: ${errorText(e)}`);
        }
        continue;
      }
      if (status !== 200) {
        res.destroy();
        throw refused(`the site answered HTTP ${status}`);
      }
      const { type, charset } = contentType(res.headers['content-type']);
      if (!TEXT_TYPES.has(type)) {
        res.destroy();
        throw refused(`it is ${type || 'of no stated type'}, not a web page or text`);
      }
      const read = await readBody(res, signal);
      const body = decode(read.data, charset);
      if (body.includes('\0')) throw refused('it is not text');
      return { url: url.href, type, body, cut: read.cut };
    }
  } catch (e) {
    throw refused(failure(e, signal));
  }
}

/**
 * Bytes as text in the page's charset; UTF-8 when it names none Fenix knows.
 * @param {Buffer} data
 * @param {string} charset
 * @returns {string}
 */
function decode(data, charset) {
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}
