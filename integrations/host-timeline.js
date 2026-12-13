import { config } from '../config.js';
import { clip, formatDuration, settle } from '../utils/helpers.js';
import { clock, dayLabel, HOUR_MS } from '../utils/time.js';
import { alertAnnotations, lokiRange, promRange } from './grafana.js';
import { checkName, HEALTH_METRIC, lokiHostFor, NOTABLE, serverOf } from './host-health.js';
import { ERROR_LINE_RE, groupLogLines } from './log-lines.js';
import { PG_NOTABLE } from './postgres-health.js';
import { instance, q, REAL_FS } from './promql.js';

// The one place a server's events over a window are put in time order (host_diagnose): metrics from node_exporter,
// postgres_exporter and the app's health exporter, error logs from Loki and alert state changes from Grafana, all read
// through Grafana. Each metric is compared with the hour before the window (its baseline): an episode starts when it
// leaves the baseline or crosses a bad level for a few samples in a row, and ends when it is back for as long. Links
// between events come only from known cause → effect pairs whose order in time fits; they are timing, not proof.

/** Seconds of baseline before the window. */
const BASELINE_SEC = HOUR_MS / 1000;
/** Samples in a row that start or end an episode, so one spike is not an event. */
const SUSTAIN = 2;
/** Samples aimed for over baseline and window together. */
const TARGET_POINTS = 300;
/** Most events shown; peaks are dropped first, then the latest events. */
const MAX_EVENTS = 60;
/** Error lines read per window, and new error patterns shown. */
const MAX_ERROR_LINES = 1000;
const MAX_NEW_ERRORS = 8;
/** Alert state changes read for the window (every host; filtered here). */
const MAX_ANNOTATIONS = 1000;
/** Error lines per minute a service must reach, and how many times its baseline, before its errors count as a burst. */
const ERRORS_PER_MIN = 10;
const ERROR_BURST_FACTOR = 3;
/** Most minutes from a cause's start to its effect's start for a link. */
const MAX_LINK_SEC = 15 * 60;
const MAX_LINKS = 5;
const SAMPLE_CHARS = 200;
/** A stack frame ("at Socket._onTimeout (node:net:605:8)"): part of an error logged above it, not an error of its own. */
const STACK_FRAME_RE = /^\s*at\s/;

/**
 * A metric the timeline follows.
 * @typedef {Object} Signal
 * @property {string} key - what links refer to (`disk`, `pg_conn`, ...); a series split by label gets `key:value`
 * @property {string} label - for people ("memory used"); a split series adds its label value
 * @property {(I: string, ctx: { host: string, rate: string }) => string} expr - PromQL for the instance matcher
 * @property {string} [by] - the label each series is split by (mountpoint, ...)
 * @property {(metric: Record<string, string>) => string} [name] - a split series' name, when not the `by` label
 * @property {'up' | 'down'} bad - which way is bad
 * @property {number | null} level - a value that is bad by itself (at or above it for `up`, below it for `down`)
 * @property {number} delta - change from the baseline that counts as leaving it
 * @property {boolean} [binary] - on or off (up/down, ok/failing): no peak, and its value is the whole event
 * @property {(v: number) => string} format
 */

const pct = (/** @type {number} */ v) => `${Math.round(v)}%`;
const ok = (/** @type {number} */ v) => (v >= 0.5 ? 'ok' : 'failing');

/** @type {Signal[]} */
const SIGNALS = [
  {
    key: 'cpu',
    label: 'CPU busy',
    expr: (I, { rate }) =>
      `100 * (1 - sum(rate(node_cpu_seconds_total{${I},mode="idle"}[${rate}])) / sum(rate(node_cpu_seconds_total{${I}}[${rate}])))`,
    bad: 'up',
    level: 90,
    delta: 40,
    format: pct,
  },
  {
    key: 'iowait',
    label: 'CPU waiting on disk (iowait)',
    expr: (I, { rate }) =>
      `100 * sum(rate(node_cpu_seconds_total{${I},mode="iowait"}[${rate}])) / sum(rate(node_cpu_seconds_total{${I}}[${rate}]))`,
    bad: 'up',
    level: 20,
    delta: 15,
    format: pct,
  },
  {
    key: 'load',
    label: 'load per CPU',
    expr: (I) => `max(node_load1{${I}}) / count(node_cpu_seconds_total{${I},mode="idle"})`,
    bad: 'up',
    level: 2 * NOTABLE.loadPerCpu,
    delta: NOTABLE.loadPerCpu,
    format: (v) => v.toFixed(1),
  },
  {
    key: 'memory',
    label: 'memory used',
    expr: (I) => `100 * (1 - max(node_memory_MemAvailable_bytes{${I}}) / max(node_memory_MemTotal_bytes{${I}}))`,
    bad: 'up',
    level: NOTABLE.memUsedPct,
    delta: 20,
    format: pct,
  },
  {
    key: 'swap',
    label: 'swap used',
    expr: (I) => `(max(node_memory_SwapTotal_bytes{${I}}) - max(node_memory_SwapFree_bytes{${I}})) / 1e6`,
    bad: 'up',
    level: null,
    delta: NOTABLE.swapGrowthMb,
    format: (v) => `${Math.round(v)} MB`,
  },
  {
    key: 'disk',
    label: 'disk used',
    expr: (I) =>
      `max by (mountpoint) (100 - 100 * node_filesystem_free_bytes{${I},${REAL_FS}} / node_filesystem_size_bytes{${I},${REAL_FS}})`,
    by: 'mountpoint',
    bad: 'up',
    level: 90,
    delta: 5,
    format: pct,
  },
  {
    key: 'diskbusy',
    label: 'disk busy',
    expr: (I, { rate }) => `100 * max(rate(node_disk_io_time_seconds_total{${I}}[${rate}]))`,
    bad: 'up',
    level: 90,
    delta: 50,
    format: pct,
  },
  {
    key: 'pg_up',
    label: 'Postgres',
    expr: (I) => `max(pg_up{${I}})`,
    bad: 'down',
    level: 0.5,
    delta: 0.5,
    binary: true,
    format: (v) => (v >= 0.5 ? 'up' : 'down'),
  },
  {
    key: 'pg_conn',
    label: 'Postgres connections used',
    expr: (I) =>
      `100 * sum(pg_stat_database_numbackends{${I}}) / (max(pg_settings_max_connections{${I}}) - max(pg_settings_superuser_reserved_connections{${I}}))`,
    bad: 'up',
    level: PG_NOTABLE.connectionsPct,
    delta: 30,
    format: pct,
  },
  {
    key: 'pg_longtx',
    label: 'oldest Postgres transaction',
    expr: (I) => `max(pg_stat_activity_max_tx_duration{${I}})`,
    bad: 'up',
    level: PG_NOTABLE.longTxSec,
    delta: PG_NOTABLE.longTxSec,
    format: formatDuration,
  },
  {
    key: 'pg_idletx',
    label: 'Postgres connections idle in a transaction',
    expr: (I) => `sum(pg_stat_activity_count{${I},state=~"idle in transaction.*"})`,
    bad: 'up',
    level: null,
    delta: 5,
    format: (v) => String(Math.round(v)),
  },
  {
    key: 'pg_locks',
    label: 'Postgres exclusive locks',
    expr: (I) => `sum(pg_locks_count{${I},mode="accessexclusivelock"})`,
    bad: 'up',
    level: null,
    delta: 3,
    format: (v) => String(Math.round(v)),
  },
  {
    key: 'pg_deadlocks',
    label: 'Postgres deadlocks',
    expr: (I, { rate }) => `sum(increase(pg_stat_database_deadlocks{${I}}[${rate}]))`,
    bad: 'up',
    level: 1,
    delta: 1,
    format: (v) => String(Math.round(v)),
  },
  {
    key: 'check',
    label: `${config.grafana.app.name} check`,
    expr: (_I, { host }) => `{__name__=~"${q(HEALTH_METRIC)}",server_name="${q(host)}"}`,
    name: checkName,
    bad: 'down',
    level: 0.5,
    delta: 0.5,
    binary: true,
    format: ok,
  },
];

/** Signal keys whose series only exist where the app's health exporter or the Postgres exporter runs. */
const OPTIONAL = new Set(['check', 'pg_up', 'pg_conn', 'pg_longtx', 'pg_idletx', 'pg_locks', 'pg_deadlocks']);

/**
 * Known causes and what they lead to, by signal key (a split series matches its key before the colon): a link is
 * drawn when the cause started first, within MAX_LINK_SEC.
 * @type {Array<{ cause: string, effects: string[], why: string }>}
 */
const LINKS = [
  {
    cause: 'disk',
    effects: ['pg_up', 'check', 'errors'],
    why: 'a full disk stops writes, so Postgres and the app fail',
  },
  {
    cause: 'memory',
    effects: ['swap', 'iowait', 'load', 'check', 'errors'],
    why: 'short of memory, the server swaps and tasks wait on the disk',
  },
  { cause: 'swap', effects: ['iowait', 'load'], why: 'swapping makes tasks wait on the disk' },
  { cause: 'iowait', effects: ['load'], why: 'tasks waiting on the disk raise the load without using CPU' },
  {
    cause: 'diskbusy',
    effects: ['iowait', 'load', 'check'],
    why: 'a saturated disk makes everything that reads or writes wait',
  },
  { cause: 'cpu', effects: ['load', 'check', 'errors'], why: 'a busy CPU slows every request' },
  {
    cause: 'pg_longtx',
    effects: ['pg_conn', 'pg_idletx', 'pg_locks', 'check', 'errors'],
    why: 'a long transaction holds locks and connections that other queries wait for',
  },
  {
    cause: 'pg_locks',
    effects: ['pg_conn', 'check', 'errors'],
    why: 'an exclusive lock blocks every query on its table',
  },
  { cause: 'pg_conn', effects: ['check', 'errors'], why: 'with the connections used up, requests wait and time out' },
  { cause: 'pg_up', effects: ['check', 'errors'], why: 'without Postgres the app cannot work' },
];

/**
 * @typedef {Object} TimelineEvent
 * @property {number} at - unix seconds
 * @property {'state' | 'onset' | 'peak' | 'recovery' | 'alert' | 'log' | 'gap'} kind
 * @property {string} key - the signal (`memory`, `disk:/`, `errors:worker`), or `alert` / `log` / `gap`
 * @property {string} text
 */

/**
 * @typedef {Object} Episode
 * @property {number} start - unix seconds of its first abnormal sample
 * @property {number} startValue
 * @property {{ at: number, value: number }} worst
 * @property {number | null} end - first sample of the run that ended it; null while it lasts
 * @property {number | null} endValue
 */

/**
 * The middle value, or null without values.
 * @param {number[]} values
 * @returns {number | null}
 */
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Whether a value is out of the ordinary for a signal: past its bad level, or away from the baseline by its delta in
 * the bad direction.
 * @param {number} value
 * @param {number | null} base - baseline median
 * @param {Pick<Signal, 'bad' | 'level' | 'delta'>} signal
 * @returns {boolean}
 */
export function abnormal(value, base, { bad, level, delta }) {
  if (bad === 'up') return (level !== null && value >= level) || (base !== null && value - base >= delta);
  return (level !== null && value < level) || (base !== null && base - value >= delta);
}

/**
 * The episodes in a series: SUSTAIN abnormal samples in a row start one (at the first of them), SUSTAIN normal ones
 * end it.
 * @param {Array<[number, number]>} points - [unix seconds, value], oldest first
 * @param {number | null} base
 * @param {Pick<Signal, 'bad' | 'level' | 'delta'>} signal
 * @returns {Episode[]}
 */
export function episodes(points, base, signal) {
  /** @type {Episode[]} */
  const found = [];
  /** @type {Episode | null} */
  let open = null;
  let run = 0;
  /** @type {[number, number] | null} */
  let runStart = null;
  const worse = (/** @type {number} */ a, /** @type {number} */ b) => (signal.bad === 'up' ? a > b : a < b);
  for (const point of points) {
    const [at, value] = point;
    const out = abnormal(value, base, signal);
    if (!open) {
      if (!out) {
        run = 0;
        continue;
      }
      if (run++ === 0) runStart = point;
      if (run >= SUSTAIN && runStart) {
        const [from, first] = runStart;
        open = { start: from, startValue: first, worst: { at: from, value: first }, end: null, endValue: null };
        if (worse(value, first)) open.worst = { at, value };
        found.push(open);
        run = 0;
      }
      continue;
    }
    if (out) {
      run = 0;
      if (worse(value, open.worst.value)) open.worst = { at, value };
      continue;
    }
    if (run++ === 0) runStart = point;
    if (run >= SUSTAIN && runStart) {
      open.end = runStart[0];
      open.endValue = runStart[1];
      open = null;
      run = 0;
    }
  }
  return found;
}

/**
 * The events of one series in the window, given its baseline.
 * @param {Signal} signal
 * @param {string} key
 * @param {string} label
 * @param {Array<[number, number]>} baseline
 * @param {Array<[number, number]>} window
 * @returns {TimelineEvent[]}
 */
export function seriesEvents(signal, key, label, baseline, window) {
  if (!window.length) return [];
  const base = median(baseline.map(([, v]) => v));
  const f = signal.format;
  // Already bad in the baseline: one line saying so, since there is no start to show
  if (base !== null && abnormal(base, null, signal)) {
    return [{ at: window[0][0], kind: 'state', key, text: `${label} was already ${f(base)} in the hour before` }];
  }
  const was = base === null ? '' : ` (was ${f(base)})`;
  const binary = signal.binary === true;
  /** @type {TimelineEvent[]} */
  const events = [];
  for (const e of episodes(window, base, signal)) {
    const rose = signal.bad === 'up' ? 'rose to' : 'fell to';
    events.push({
      at: e.start,
      kind: 'onset',
      key,
      text: binary ? `${label} ${f(e.startValue)}` : `${label} ${rose} ${f(e.startValue)}${was}`,
    });
    if (!binary && e.worst.at !== e.start && Math.abs(e.worst.value - e.startValue) >= signal.delta / 2) {
      events.push({ at: e.worst.at, kind: 'peak', key, text: `${label} at its worst: ${f(e.worst.value)}` });
    }
    if (e.end !== null && e.endValue !== null) {
      events.push({
        at: e.end,
        kind: 'recovery',
        key,
        text: binary ? `${label} ${f(e.endValue)} again` : `${label} back to ${f(e.endValue)}`,
      });
    }
  }
  return events;
}

/**
 * Times without host metrics: a series sample missing for longer than Prometheus fills in (5 minutes) plus a step.
 * @param {number[]} times - unix seconds of the samples, oldest first
 * @param {{ start: number, end: number, step: number }} window
 * @returns {TimelineEvent[]}
 */
export function gaps(times, { start, end, step }) {
  const tooLong = 300 + 2 * step;
  /** @type {TimelineEvent[]} */
  const found = [];
  let last = start;
  for (const t of times.filter((t) => t >= start)) {
    if (t - last > tooLong) {
      found.push({ at: last, kind: 'gap', key: 'gap', text: `no host metrics from ${clock(last)} to ${clock(t)}` });
    }
    last = t;
  }
  if (end - last > tooLong) {
    found.push({ at: last, kind: 'gap', key: 'gap', text: `no host metrics since ${clock(last)}` });
  }
  return found;
}

/**
 * The labels of an alert annotation, from the braces in its text.
 * @param {string} text
 * @returns {Record<string, string>}
 */
export function alertLabels(text) {
  const inside = /\{([^}]*)\}/.exec(text)?.[1] ?? '';
  return Object.fromEntries(
    inside
      .split(', ')
      .map((pair) => pair.split('='))
      .filter((kv) => kv.length >= 2)
      .map(([k, ...v]) => [k.trim(), v.join('=').trim()]),
  );
}

/**
 * When alerts about a server fired and resolved (pending flaps left out).
 * @param {import('./grafana.js').AlertAnnotation[]} annotations
 * @param {string} host
 * @param {{ start: number, end: number }} window
 * @returns {TimelineEvent[]}
 */
export function alertEvents(annotations, host, { start, end }) {
  const server = host.toLowerCase();
  /** One event per change, rule and minute: a rule with several label sets changes them all at once. */
  const byMinute = new Map();
  for (const a of annotations) {
    const at = a.time / 1000;
    if (at < start || at > end) continue;
    if (!Object.values(alertLabels(a.text)).some((v) => serverOf(v.toLowerCase()) === server)) continue;
    const change =
      a.newState === 'Alerting' ? 'fired' : a.prevState === 'Alerting' && a.newState === 'Normal' ? 'resolved' : null;
    if (!change) continue;
    const key = `${change}\n${a.alertName}\n${Math.floor(at / 60)}`;
    const seen = byMinute.get(key);
    if (seen) seen.count++;
    else byMinute.set(key, { at, change, rule: a.alertName, count: 1 });
  }
  return [...byMinute.values()].map((e) => ({
    at: e.at,
    kind: /** @type {const} */ ('alert'),
    key: 'alert',
    text: `alert ${e.change}: ${e.rule}${e.count > 1 ? ` (${e.count} times)` : ''}`,
  }));
}

/**
 * Error patterns that showed up in the window but not in the baseline, most frequent first, at most MAX_NEW_ERRORS.
 * @param {import('./grafana.js').LokiStream[]} baseline
 * @param {import('./grafana.js').LokiStream[]} window
 * @returns {TimelineEvent[]}
 */
export function newErrors(baseline, window) {
  const seen = new Set(groupLogLines(baseline).groups.map((g) => `${g.service}\n${g.pattern}`));
  return groupLogLines(window)
    .groups.filter((g) => g.problem && !STACK_FRAME_RE.test(g.sample) && !seen.has(`${g.service}\n${g.pattern}`))
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_NEW_ERRORS)
    .map((g) => ({
      at: g.first,
      kind: /** @type {const} */ ('log'),
      key: `errors:${g.service}`,
      text: `new error in ${g.service} (${g.count}×): ${clip(g.sample, SAMPLE_CHARS)}`,
    }));
}

/**
 * Cause → effect pairs among the episodes' starts whose timing fits a known link, earliest first.
 * @param {TimelineEvent[]} events
 * @returns {string[]}
 */
export function links(events) {
  const starts = events.filter((e) => e.kind === 'onset' || (e.kind === 'log' && e.key.startsWith('errors:')));
  const base = (/** @type {string} */ key) => key.split(':')[0];
  /** First start per key, so a flapping signal links once. */
  const first = new Map();
  for (const e of starts) if (!first.has(e.key)) first.set(e.key, e);
  /** @type {Array<{ at: number, text: string }>} */
  const found = [];
  for (const cause of first.values()) {
    const rule = LINKS.find((l) => l.cause === base(cause.key));
    if (!rule) continue;
    for (const effect of first.values()) {
      const lag = effect.at - cause.at;
      if (effect === cause || !rule.effects.includes(base(effect.key)) || lag < 0 || lag > MAX_LINK_SEC) continue;
      const gap = lag < 60 ? 'at the same time as' : `${formatDuration(lag)} before`;
      found.push({
        at: cause.at,
        text: `${cause.text} (${clock(cause.at)}) came ${gap} ${effect.text} (${clock(effect.at)}): ${rule.why}`,
      });
    }
  }
  return found
    .sort((a, b) => a.at - b.at)
    .slice(0, MAX_LINKS)
    .map((l) => l.text);
}

/**
 * @typedef {Object} HostTimeline
 * @property {string} host
 * @property {number} baselineStart
 * @property {number} start
 * @property {number} end
 * @property {boolean} reachable - whether any host metric came in the window
 * @property {TimelineEvent[]} events - oldest first
 * @property {string[]} links
 * @property {string[]} missing - what could not be read, or does not exist for this server
 */

/**
 * [unix seconds, value] pairs of a series.
 * @param {import('./grafana.js').PromSeries} series
 * @returns {Array<[number, number]>}
 */
const pointsOf = (series) =>
  series.values
    .map(([t, v]) => /** @type {[number, number]} */ ([Number(t), Number(v)]))
    .filter(([, v]) => Number.isFinite(v));

/**
 * The events on a server over [start, end], each metric compared with the hour before.
 * @param {string} host - server name (node_exporter instance)
 * @param {{ start: number, end: number }} window - unix seconds
 * @returns {Promise<HostTimeline>}
 */
export async function collectHostTimeline(host, { start, end }) {
  const baselineStart = start - BASELINE_SEC;
  const step = Math.max(30, Math.ceil((end - baselineStart) / TARGET_POINTS / 15) * 15);
  const rate = `${Math.max(120, 2 * step)}s`;
  const I = instance(host);
  const lokiHost = lokiHostFor(host).then(q);
  const errorLines = (/** @type {number} */ from, /** @type {number} */ to) =>
    settle(lokiHost.then((L) => lokiRange(`{host="${L}"} |~ "${q(ERROR_LINE_RE)}"`, from, to, MAX_ERROR_LINES)));

  const [series, errorRate, baselineErrors, windowErrors, annotations] = await Promise.all([
    Promise.all(SIGNALS.map((s) => settle(promRange(s.expr(I, { host, rate }), baselineStart, end, step)))),
    settle(
      lokiHost.then((L) =>
        lokiRange(
          `sum by (service) (count_over_time({host="${L}"} |~ "${q(ERROR_LINE_RE)}" [${step}s]))`,
          baselineStart,
          end,
          MAX_ERROR_LINES,
        ),
      ),
    ),
    errorLines(baselineStart, start),
    errorLines(start, end),
    settle(alertAnnotations(start, end, MAX_ANNOTATIONS)),
  ]);

  /** @type {TimelineEvent[]} */
  const events = [];
  /** @type {string[]} */
  const missing = [];
  let reachable = false;
  SIGNALS.forEach((signal, i) => {
    const result = series[i];
    if (result === null) {
      missing.push(`${signal.label} (query failed)`);
      return;
    }
    if (!result.length) {
      if (!OPTIONAL.has(signal.key)) missing.push(signal.label);
      return;
    }
    for (const s of result) {
      const pts = pointsOf(s);
      const part = signal.name ? signal.name(s.metric) : signal.by ? s.metric[signal.by] : '';
      const key = part ? `${signal.key}:${part}` : signal.key;
      const label = part ? `${signal.label} ${part}` : signal.label;
      const inWindow = pts.filter(([t]) => t >= start);
      if (signal.key === 'cpu') {
        reachable = inWindow.length > 0;
        events.push(
          ...gaps(
            inWindow.map(([t]) => t),
            { start, end, step },
          ),
        );
      }
      events.push(
        ...seriesEvents(
          signal,
          key,
          label,
          pts.filter(([t]) => t < start),
          inWindow,
        ),
      );
    }
  });
  if (series[SIGNALS.findIndex((s) => s.key === 'pg_up')]?.length === 0) {
    missing.push('Postgres (no exporter on this server)');
  }

  if (errorRate === null) missing.push('error log volume (query failed)');
  for (const s of /** @type {import('./grafana.js').PromSeries[]} */ (/** @type {unknown} */ (errorRate ?? []))) {
    const service = s.metric.service || 'unknown';
    const perMin = (/** @type {number} */ v) => (v * 60) / step;
    const pts = pointsOf(s).map(([t, v]) => /** @type {[number, number]} */ ([t, perMin(v)]));
    const base = median(pts.filter(([t]) => t < start).map(([, v]) => v)) ?? 0;
    const burst = /** @type {Signal} */ ({
      key: 'errors',
      label: `errors in ${service}`,
      expr: () => '',
      bad: 'up',
      level: null,
      delta: Math.max(ERRORS_PER_MIN, base * ERROR_BURST_FACTOR),
      format: (v) => `${Math.round(v)} per minute`,
    });
    events.push(
      ...seriesEvents(
        burst,
        `errors:${service}`,
        burst.label,
        pts.filter(([t]) => t < start),
        pts.filter(([t]) => t >= start),
      ),
    );
  }
  if (baselineErrors === null || windowErrors === null) missing.push('error lines (query failed)');
  else events.push(...newErrors(baselineErrors, windowErrors));

  if (annotations === null) missing.push('Grafana alerts (query failed)');
  else events.push(...alertEvents(annotations, host, { start, end }));

  events.sort((a, b) => a.at - b.at);
  return { host, baselineStart, start, end, reachable, events, links: links(events), missing };
}

/**
 * The timeline as text for the model: a header, the events (at most MAX_EVENTS: peaks go first, then the latest), the
 * links, and what was not measured.
 * @param {HostTimeline} t
 * @returns {string}
 */
export function timelineText(t) {
  let shown = t.events;
  if (shown.length > MAX_EVENTS) shown = shown.filter((e) => e.kind !== 'peak');
  const cut = shown.length > MAX_EVENTS ? shown.length - MAX_EVENTS : 0;
  if (cut) shown = shown.slice(0, MAX_EVENTS);
  const lines = [
    `${t.host}, ${dayLabel(t.start)} ${clock(t.start)}–${clock(t.end)} (${config.timeZone}); each metric compared with ` +
      `${clock(t.baselineStart)}–${clock(t.start)}.`,
    'Timeline:',
    ...(shown.length ? shown.map((e) => `${clock(e.at)} ${e.text}`) : ['- Nothing left its usual range.']),
  ];
  if (cut || shown.length < t.events.length) {
    lines.push(`(${t.events.length - shown.length} more events left out; ask for a shorter window.)`);
  }
  if (t.links.length) lines.push('Possible links (timing only, not proof):', ...t.links.map((l) => `- ${l}`));
  if (t.missing.length) lines.push(`Not measured: ${t.missing.join('; ')}.`);
  return lines.join('\n');
}
