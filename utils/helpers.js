import { maskTokens } from './mask-secrets.js';

// The one home of small, pure helpers for text people and the model read: tool results, error text, cutting,
// and numbers, money, percentages, sizes and durations. Use these instead of formatting by hand.

/**
 * Wrap a message string in the standard MCP tool result shape, without any token or key it holds (maskTokens).
 * @param {string} text
 * @param {boolean} [isError]
 * @returns {{ content: Array<{type: 'text', text: string}>, isError?: boolean }}
 */
export function textResult(text, isError = false) {
  /** @type {{ content: Array<{type: 'text', text: string}>, isError?: boolean }} */
  const result = { content: [{ type: 'text', text: maskTokens(text) }] };
  if (isError) result.isError = true;
  return result;
}

/**
 * The text of a thrown value, for logs, replies and tool errors: a Slack API error's code (`channel_not_found`),
 * else the Error's message, else the value as text. Never `${e}`, which adds "Error: " and differs per site.
 * @param {unknown} e
 * @returns {string}
 */
export function errorText(e) {
  const slackCode = /** @type {{ data?: { error?: unknown } } | null} */ (e)?.data?.error;
  if (typeof slackCode === 'string' && slackCode) return slackCode;
  return e instanceof Error ? e.message : String(e);
}

/**
 * A tool's error result: "<what failed>: <error text>", flagged as an error so the agent sees it as one.
 * @param {string} what - e.g. 'TeamCity error', 'Failed to read file'
 * @param {unknown} e
 */
export const toolError = (what, e) => textResult(`${what}: ${errorText(e)}`, true);

/**
 * A call that may fail without failing what it is part of (a report, a reply): null instead of an error.
 * @template T
 * @param {Promise<T>} promise
 * @returns {Promise<T | null>}
 */
export const settle = (promise) => promise.catch(() => null);

/**
 * Shorten text for display at a word boundary, marking the cut with "…", so a reader (or the model) can tell
 * text is missing. Never cut text with a bare `slice()`.
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

/**
 * Extract the short display name from a fully-qualified TC test name.
 * "suite: package: My Test Name" -> "My Test Name"
 * @param {string | undefined} name
 * @returns {string}
 */
export function shortTestName(name) {
  return ((name || '').split(':').pop() ?? '').trim();
}

/**
 * How to show each of several test names in one list: the short name, or the full name where two tests share a
 * short name, so they can be told apart.
 * @param {string[]} names
 * @returns {Map<string, string>} full name → label
 */
export function testLabels(names) {
  const unique = [...new Set(names)];
  const shared = new Map();
  for (const name of unique) {
    const short = shortTestName(name);
    shared.set(short, (shared.get(short) || 0) + 1);
  }
  return new Map(
    unique.map((name) => {
      const short = shortTestName(name);
      return [name, shared.get(short) > 1 ? name : short];
    }),
  );
}

/**
 * Return an overflow suffix line when `total` exceeds `shown`.
 * @param {number} total
 * @param {number} shown
 * @param {string} [indent]
 * @returns {string | null}
 */
export function andMore(total, shown, indent = '  ') {
  if (total <= shown) return null;
  return `${indent}… and ${total - shown} more`;
}

/**
 * 845 -> `845`, 12345 -> `12.3k`, 1234567 -> `1.23M`
 * @param {number} n
 * @returns {string}
 */
export function compact(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/**
 * @param {number} usd
 * @returns {string}
 */
export function money(usd) {
  if (usd > 0 && usd < 0.01) return '<$0.01';
  return `$${usd.toFixed(2)}`;
}

/** Groups of thousands, cached: what thousands() formats with. */
const THOUSANDS = new Intl.NumberFormat('en');

/**
 * A whole count for people, in groups of thousands: 12345 -> "12,345".
 * @param {number} n
 * @returns {string}
 */
export const thousands = (n) => THOUSANDS.format(n);

/**
 * Milliseconds as seconds for people, to a tenth: 2345 -> "2.3 s".
 * @param {number} ms
 * @returns {string}
 */
export const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Text made literal inside a regular expression.
 * @param {string} text
 * @returns {string}
 */
export const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Text without ANSI colour codes (build and container logs).
 * @param {string} text
 * @returns {string}
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI colour codes start with ESC (\x1b)
export const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*m/g, '');

/**
 * A share for people: 0.256 -> "26%".
 * @param {number} share - 0 to 1
 * @returns {string}
 */
export const percent = (share) => `${Math.round(share * 100)}%`;

/**
 * A byte count for people: "1.25 GB", "24.0 MB", "380 KB".
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * A duration for people: "45 s", "12 min", "1.5 h".
 * @param {number} sec
 * @returns {string}
 */
export function formatDuration(sec) {
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 90 * 60) return `${Math.round(sec / 60)} min`;
  return `${(sec / 3600).toFixed(1)} h`;
}
