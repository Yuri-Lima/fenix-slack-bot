import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

// Grafana as the timeline reads it: every query answered from these fakes
/** @type {Record<string, Array<[number, number]>>} */
let promSeries = {};
/** @type {any[]} */
let errorLines = [];
/** @type {any[]} */
let annotations = [];
const promRange = mock.fn(async (/** @type {string} */ expr) => {
  const key = Object.keys(promSeries).find((k) => expr.includes(k));
  return key ? [{ metric: {}, values: promSeries[key].map(([t, v]) => [t, String(v)]) }] : [];
});
mock.module('../../integrations/grafana.js', {
  namedExports: {
    promRange,
    promQuery: async () => [],
    lokiRange: async (/** @type {string} */ expr, /** @type {number} */ from) =>
      expr.startsWith('sum by') || from < T0 ? [] : errorLines,
    lokiInstant: async () => [],
    lokiLabelValues: async () => ['web-01'],
    alertAnnotations: async () => annotations,
  },
});
const {
  abnormal,
  alertEvents,
  alertLabels,
  collectHostTimeline,
  episodes,
  gaps,
  links,
  median,
  newErrors,
  seriesEvents,
  timelineText,
} = await import('../../integrations/host-timeline.js');

/** 10:00 UTC on a day, and a minute. */
const T0 = Date.parse('2026-12-13T10:00:00Z') / 1000;
const MIN = 60;
/** One value a minute from `from`. @param {number} from @param {number[]} values @returns {Array<[number, number]>} */
const series = (from, values) => values.map((v, i) => [from + i * MIN, v]);
const MEMORY = /** @type {const} */ ({ bad: 'up', level: 85, delta: 20, format: (/** @type {number} */ v) => `${v}%` });

describe('baseline and episodes', () => {
  it('takes the median, and counts a value as abnormal past its level or its delta from the baseline', () => {
    assert.strictEqual(median([5, 1, 3]), 3);
    assert.strictEqual(median([1, 2, 3, 4]), 2.5);
    assert.strictEqual(median([]), null);
    assert.ok(abnormal(86, 40, MEMORY));
    assert.ok(abnormal(61, 40, MEMORY));
    assert.ok(!abnormal(59, 40, MEMORY));
    assert.ok(abnormal(0, 1, { bad: 'down', level: 0.5, delta: 0.5 }));
  });

  it('starts an episode after two abnormal samples, ignores a single spike, and ends it after two normal ones', () => {
    const found = episodes(series(T0, [40, 95, 40, 70, 90, 97, 80, 40, 40, 40]), 40, MEMORY);
    assert.strictEqual(found.length, 1);
    assert.deepStrictEqual(found[0], {
      start: T0 + 3 * MIN,
      startValue: 70,
      worst: { at: T0 + 5 * MIN, value: 97 },
      end: T0 + 7 * MIN,
      endValue: 40,
    });
  });
});

describe('seriesEvents', () => {
  const signal = /** @type {any} */ ({ ...MEMORY, key: 'memory', label: 'memory used' });

  it('tells when it rose, its worst and when it came back, against the baseline', () => {
    const events = seriesEvents(
      signal,
      'memory',
      'memory used',
      series(T0 - 10 * MIN, [40, 40, 40]),
      series(T0, [70, 90, 97, 40, 40]),
    );
    assert.deepStrictEqual(
      events.map((e) => [e.kind, e.at - T0, e.text]),
      [
        ['onset', 0, 'memory used rose to 70% (was 40%)'],
        ['peak', 2 * MIN, 'memory used at its worst: 97%'],
        ['recovery', 3 * MIN, 'memory used back to 40%'],
      ],
    );
  });

  it('says once that it was already bad, instead of a start that is only the window edge', () => {
    const events = seriesEvents(signal, 'memory', 'memory used', series(T0 - 10 * MIN, [92, 93]), series(T0, [94, 95]));
    assert.deepStrictEqual(
      events.map((e) => [e.kind, e.text]),
      [['state', 'memory used was already 92.5% in the hour before']],
    );
  });

  it('shows an on/off signal as its state, without a peak', () => {
    const check = /** @type {any} */ ({
      bad: 'down',
      level: 0.5,
      delta: 0.5,
      binary: true,
      format: (v) => (v >= 0.5 ? 'ok' : 'failing'),
    });
    const events = seriesEvents(
      check,
      'check:worker',
      'Acme check worker',
      series(T0 - 5 * MIN, [1, 1]),
      series(T0, [1, 0, 0, 0, 1, 1]),
    );
    assert.deepStrictEqual(
      events.map((e) => [e.kind, e.text]),
      [
        ['onset', 'Acme check worker failing'],
        ['recovery', 'Acme check worker ok again'],
      ],
    );
  });
});

describe('gaps', () => {
  it('names a stretch without host metrics, and metrics that stopped', () => {
    const times = [T0, T0 + MIN, T0 + 20 * MIN, T0 + 21 * MIN];
    assert.deepStrictEqual(
      gaps(times, { start: T0, end: T0 + 21 * MIN, step: 30 }).map((g) => g.text),
      ['no host metrics from 10:01 to 10:20'],
    );
    assert.deepStrictEqual(
      gaps([T0], { start: T0, end: T0 + 30 * MIN, step: 30 }).map((g) => g.text),
      ['no host metrics since 10:00'],
    );
  });
});

describe('alerts', () => {
  const text = (/** @type {string} */ host) =>
    `High Memory Usage {Severity=Critical, alertname=High Memory Usage, instance=${host}, job=dynamic} - A=90.1, C=1`;
  const at = (/** @type {number} */ sec) => sec * 1000;

  it('reads the labels from the text, keeps the server’s fired and resolved changes, once per minute', () => {
    assert.strictEqual(alertLabels(text('web-01')).instance, 'web-01');
    const events = alertEvents(
      [
        {
          alertName: 'High Memory Usage',
          prevState: 'Pending',
          newState: 'Alerting',
          time: at(T0 + MIN),
          text: text('web-01'),
        },
        {
          alertName: 'High Memory Usage',
          prevState: 'Normal',
          newState: 'Pending',
          time: at(T0),
          text: text('web-01'),
        },
        {
          alertName: 'High Memory Usage',
          prevState: 'Pending',
          newState: 'Alerting',
          time: at(T0),
          text: text('web-01-staging'),
        },
        {
          alertName: 'Health',
          prevState: 'Alerting',
          newState: 'Normal',
          time: at(T0 + 9 * MIN),
          text: 'Health {server_name=web-01-health-exporter}',
        },
        {
          alertName: 'Health',
          prevState: 'Alerting',
          newState: 'Normal',
          time: at(T0 + 9 * MIN),
          text: 'Health {server_name=web-01-health-exporter, check=db}',
        },
      ],
      'WEB-01',
      { start: T0, end: T0 + 60 * MIN },
    );
    assert.deepStrictEqual(
      events.map((e) => e.text),
      ['alert fired: High Memory Usage', 'alert resolved: Health (2 times)'],
    );
  });
});

describe('logs and links', () => {
  const stream = (/** @type {string} */ service, /** @type {Array<[number, string]>} */ lines) => ({
    stream: { service },
    values: lines.map(([sec, line]) => [`${sec}000000000`, line]),
  });

  it('shows only error patterns the baseline did not have, and no stack frames', () => {
    const before = [stream('worker', [[T0 - MIN, 'ERROR job 17 failed: timeout']])];
    const during = [
      stream('worker', [
        [T0 + MIN, 'ERROR job 18 failed: timeout'],
        [T0 + 2 * MIN, 'ERROR pool exhausted after 30000 ms'],
        [T0 + 3 * MIN, 'ERROR pool exhausted after 30000 ms'],
        [T0 + 3 * MIN, '    at Socket._onTimeout (node:net:605:8)'],
      ]),
    ];
    const events = newErrors(before, during);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].at, T0 + 2 * MIN);
    assert.match(events[0].text, /^new error in worker \(2×\): ERROR pool exhausted/);
  });

  it('links a cause to an effect that started after it, within the limit, and nothing else', () => {
    const onset = (/** @type {string} */ key, /** @type {number} */ min) =>
      /** @type {const} */ ({ at: T0 + min * MIN, kind: 'onset', key, text: `${key} rose` });
    const found = links([onset('memory', 0), onset('iowait', 3), onset('load', 40), onset('pg_conn', 5)]);
    assert.deepStrictEqual(found, [
      'memory rose (10:00) came 3 min before iowait rose (10:03): short of memory, the server swaps and tasks wait on the disk',
    ]);
  });
});

describe('collectHostTimeline', () => {
  it('puts metrics, new errors and alerts in one time order, and says what was not measured', async () => {
    const start = T0;
    const end = T0 + 30 * MIN;
    const flat = (/** @type {number} */ v) => series(start - 60 * MIN, Array(91).fill(v));
    const memory = series(start - 60 * MIN, [...Array(70).fill(40), 90, 95, 96, 95, ...Array(17).fill(95)]);
    // Matched in this order: the load query also counts CPUs (mode="idle")
    promSeries = { node_load1: flat(0.2), MemAvailable: memory, 'mode="idle"': flat(10) };
    errorLines = [
      { stream: { service: 'worker' }, values: [[`${T0 + 12 * MIN}000000000`, 'ERROR out of memory: killed']] },
    ];
    annotations = [
      {
        alertName: 'High Memory Usage',
        prevState: 'Pending',
        newState: 'Alerting',
        time: (T0 + 15 * MIN) * 1000,
        text: 'High Memory Usage {instance=web-01}',
      },
    ];
    const t = await collectHostTimeline('web-01', { start, end });
    assert.ok(t.reachable);
    assert.deepStrictEqual(
      t.events.filter((e) => e.kind !== 'peak').map((e) => `${e.at - T0} ${e.text}`),
      [
        `${10 * MIN} memory used rose to 90% (was 40%)`,
        `${12 * MIN} new error in worker (1×): ERROR out of memory: killed`,
        `${15 * MIN} alert fired: High Memory Usage`,
      ],
    );
    assert.ok(t.missing.includes('Postgres (no exporter on this server)'), t.missing.join('; '));
    const text = timelineText(t);
    assert.match(
      text,
      /^web-01, .* 10:00–10:30 \(.*\); each metric compared with 09:00–10:00\.\nTimeline:\n10:10 memory used/,
    );
    assert.match(
      text,
      /Possible links \(timing only, not proof\):\n- memory used rose to 90% \(was 40%\) \(10:10\) came 2 min before new error in worker/,
    );
  });
});
