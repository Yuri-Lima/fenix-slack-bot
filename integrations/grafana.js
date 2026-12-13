import { baseUrl, config } from '../config.js';
import { createTokenReader } from '../utils/tokens.js';
import { serviceClient } from './http.js';

const GRAFANA_BASE = baseUrl(config.grafana.url);
const { prometheusUid, lokiUid } = config.grafana;

// Read-only service account (Viewer role); Fenix only ever issues GET requests. Every query needs both data
// sources, so a missing UID counts as Grafana not being configured.
const request = serviceClient({
  service: 'Grafana',
  base: GRAFANA_BASE && prometheusUid && lokiUid ? GRAFANA_BASE : null,
  getToken: createTokenReader('GRAFANA_TOKEN', '.grafana_token'),
  configHint: 'grafana.url, grafana.prometheusUid and grafana.lokiUid',
});

/**
 * GET a Grafana API path and parse the JSON body.
 * @param {string} path - Path under the Grafana base URL, starting with `/`
 * @returns {Promise<any>}
 */
async function grafanaGet(path) {
  return (await request(path, { headers: { Accept: 'application/json' } })).json();
}

/** @typedef {{ metric: Record<string, string>, value: [number, string] }} PromSample */
/** @typedef {{ metric: Record<string, string>, values: Array<[number, string]> }} PromSeries */
/** @typedef {{ stream: Record<string, string>, values: Array<[string, string]> }} LokiStream */

/**
 * GET a data source API path through Grafana's proxy, with query parameters.
 * @param {string | null} uid - the data source
 * @param {string} apiPath - e.g. `/api/v1/query`
 * @param {Record<string, string>} params
 * @returns {Promise<any>}
 */
const datasourceGet = (uid, apiPath, params) =>
  grafanaGet(`/api/datasources/proxy/uid/${uid}${apiPath}?${new URLSearchParams(params)}`);

/** Loki takes times in nanoseconds. @param {number} sec */
const lokiNs = (sec) => `${Math.floor(sec)}000000000`;

/**
 * Instant PromQL query.
 * @param {string} expr
 * @param {number} [atSec] - Evaluation time (unix seconds); defaults to now
 * @returns {Promise<PromSample[]>}
 */
export async function promQuery(expr, atSec) {
  const body = await datasourceGet(prometheusUid, '/api/v1/query', {
    query: expr,
    ...(atSec && { time: String(atSec) }),
  });
  return body.data?.result || [];
}

/**
 * Range PromQL query.
 * @param {string} expr
 * @param {number} startSec
 * @param {number} endSec
 * @param {number} stepSec
 * @returns {Promise<PromSeries[]>}
 */
export async function promRange(expr, startSec, endSec, stepSec) {
  const body = await datasourceGet(prometheusUid, '/api/v1/query_range', {
    query: expr,
    start: String(startSec),
    end: String(endSec),
    step: String(stepSec),
  });
  return body.data?.result || [];
}

/**
 * Loki log query over a time range. With a limit, `forward` returns the oldest lines and
 * `backward` the newest; each stream's lines come in that order.
 * @param {string} expr - LogQL selector/pipeline
 * @param {number} startSec
 * @param {number} endSec
 * @param {number} limit
 * @param {'forward' | 'backward'} [direction]
 * @returns {Promise<LokiStream[]>}
 */
export async function lokiRange(expr, startSec, endSec, limit, direction = 'forward') {
  const body = await datasourceGet(lokiUid, '/loki/api/v1/query_range', {
    query: expr,
    start: lokiNs(startSec),
    end: lokiNs(endSec),
    limit: String(limit),
    direction,
  });
  return body.data?.result || [];
}

/**
 * Loki metric query (e.g. `sum by (service) (count_over_time(...))`) evaluated at one instant.
 * @param {string} expr
 * @param {number} atSec
 * @returns {Promise<PromSample[]>}
 */
export async function lokiInstant(expr, atSec) {
  const body = await datasourceGet(lokiUid, '/loki/api/v1/query', { query: expr, time: lokiNs(atSec) });
  return body.data?.result || [];
}

/**
 * A Grafana alert rule changing state, as its annotation records it. `text` starts with the rule name and its labels in
 * braces ("High Memory Usage {alertname=…, instance=web-01, …} - A=90.1, C=1").
 * @typedef {{ alertName: string, prevState: string, newState: string, time: number, text: string }} AlertAnnotation
 */

/**
 * Alert state changes in a time range (every rule, every host), newest first, at most `limit`.
 * @param {number} startSec
 * @param {number} endSec
 * @param {number} limit
 * @returns {Promise<AlertAnnotation[]>}
 */
export async function alertAnnotations(startSec, endSec, limit) {
  const params = { type: 'alert', from: String(startSec * 1000), to: String(endSec * 1000), limit: String(limit) };
  const body = await grafanaGet(`/api/annotations?${new URLSearchParams(params)}`);
  return Array.isArray(body) ? body : [];
}

/**
 * Values of a Loki label (e.g. every `host` that sent logs) within a time range.
 * @param {string} label
 * @param {number} startSec
 * @param {number} endSec
 * @returns {Promise<string[]>}
 */
export async function lokiLabelValues(label, startSec, endSec) {
  const body = await datasourceGet(lokiUid, `/loki/api/v1/label/${encodeURIComponent(label)}/values`, {
    start: lokiNs(startSec),
    end: lokiNs(endSec),
  });
  return body.data || [];
}
