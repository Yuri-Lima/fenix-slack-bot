import { maskSecrets } from '../utils/mask-secrets.js';

// The one place Fenix reads log lines from Loki: which lines report a problem, how a line is made readable
// (colour codes, timestamps, client addresses and secrets removed), how repeats are grouped, and how many lines
// each service wrote. Used by host_health (integrations/host-health.js) and host_logs (integrations/host-logs.js).

/** LogQL regex for lines that report a problem. */
export const ERROR_LINE_RE = '(?i)(error|exception|fatal|panic|killed|oom|timeout|refused|unreachable)';
/** The same as a JavaScript regex, for lines already read. */
const PROBLEM_RE = new RegExp(ERROR_LINE_RE.replace('(?i)', ''), 'i');

/** Longest log line kept as a sample; display code shortens it further. */
const MAX_SAMPLE_CHARS = 1000;

/**
 * A log line as people should read it: no colour codes, no leading timestamp or nginx
 * worker ids, no client IP, no secrets, and health-check JSON without the components that
 * are up, so the failing part comes first.
 * @param {string} line
 * @returns {string}
 */
export function readableLogLine(line) {
  return (
    maskSecrets(line)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strips ANSI color codes, which start with ESC (\x1b)
      .replace(/\x1b\[[0-9;]*m/g, '')
      // Leading timestamps: ISO, nginx (2026/11/13 17:38:24), Phoenix (11/13/26, 3:47 P11 -)
      .replace(/^\s*\d{4}-\d\d-\d\d[T ][\d:.,]+Z?\s*/, '')
      .replace(/^\s*\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d\s*/, '')
      .replace(/^\s*\d\d?\/\d\d?\/\d\d(\d\d)?,? \d\d?:\d\d(:\d\d)?(\s+[A-Z]\w*)?\s*-?\s*/, '')
      // nginx "37#37: *954 " worker/connection ids and the client address
      .replace(/\b\d+#\d+: (\*\d+ )?/, '')
      .replace(/,? client: [^,]+,/, ',')
      // Health-check JSON: drop the components that are fine
      .replace(/"[\w-]+":\{"status":"up"\},?/g, '')
      .replace(/,\}/g, '}')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_SAMPLE_CHARS)
  );
}

/**
 * The pattern of a line already made readable (readableLogLine): numbers, ids and times collapsed, so repeats
 * group together. Cleaning a line is the costly part, so groupers clean once and call this.
 * @param {string} readable
 * @returns {string}
 */
export function patternOfReadable(readable) {
  return readable
    .replace(/\d{4}-\d\d-\d\d[T ][\d:.,]+Z?/g, '<time>')
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b\d+(\.\d+)*\b/g, '<n>')
    .slice(0, 160);
}

/**
 * The pattern of a raw log line (see patternOfReadable).
 * @param {string} line
 * @returns {string}
 */
export const logPattern = (line) => patternOfReadable(readableLogLine(line));

/**
 * @typedef {Object} LogGroup
 * @property {string} service
 * @property {string} pattern - what the lines of the group share (see patternOfReadable)
 * @property {string} sample - Latest occurrence, readable
 * @property {number} count
 * @property {number} first - Unix seconds
 * @property {number} last - Unix seconds
 * @property {boolean} problem - Looks like an error, timeout, kill, ...
 */

/**
 * Group log lines that differ only in numbers, ids and times, per service.
 * @param {import('./grafana.js').LokiStream[]} streams
 * @returns {{ read: number, groups: LogGroup[] }} groups oldest first
 */
export function groupLogLines(streams) {
  /** @type {Map<string, LogGroup>} */
  const groups = new Map();
  let read = 0;
  for (const stream of streams) {
    const service = stream.stream.service || 'unknown';
    for (const [ns, line] of stream.values) {
      read++;
      const at = Number(ns) / 1e9;
      const sample = readableLogLine(line);
      const pattern = patternOfReadable(sample);
      const key = `${service}\n${pattern}`;
      const g = groups.get(key);
      if (!g) {
        groups.set(key, { service, pattern, sample, count: 1, first: at, last: at, problem: PROBLEM_RE.test(sample) });
        continue;
      }
      g.count++;
      if (at < g.first) g.first = at;
      if (at >= g.last) {
        g.last = at;
        g.sample = sample;
      }
    }
  }
  return { read, groups: [...groups.values()].sort((a, b) => a.first - b.first) };
}

/**
 * Lines per service, from a `sum by (service) (count_over_time(…))` query.
 * @param {import('./grafana.js').PromSample[] | null | undefined} samples
 * @returns {Record<string, number>}
 */
export const volumeByService = (samples) =>
  Object.fromEntries((samples || []).map((s) => [s.metric.service || 'unknown', Math.round(Number(s.value[1]))]));

/**
 * All lines of a volume (see volumeByService).
 * @param {Record<string, number>} byService
 * @returns {number}
 */
export const totalLines = (byService) => Object.values(byService).reduce((a, b) => a + b, 0);
