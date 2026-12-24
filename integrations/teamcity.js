import { baseUrl, config } from '../config.js';
import { createTokenReader } from '../utils/tokens.js';
import { serviceClient } from './http.js';

export const TC_BASE = baseUrl(config.teamcity.url);

const request = serviceClient({
  service: 'TeamCity',
  base: TC_BASE,
  getToken: createTokenReader('TEAMCITY_TOKEN', '.teamcity_token'),
  configHint: 'teamcity.url',
});

/** Requests in flight at once; TeamCity is shared by agent tools and build analysis. */
const MAX_CONCURRENT = 4;
/** Requests allowed to wait for a slot; beyond this, new requests fail fast. */
const MAX_QUEUED = 100;
/** How long a request may wait for a slot before it is rejected. */
const QUEUE_WAIT_MS = 60_000;

let active = 0;
/** @type {Array<{ run: () => Promise<any>, resolve: (v: any) => void, reject: (e: any) => void, timer: NodeJS.Timeout }>} */
const queue = [];

function drain() {
  while (queue.length > 0 && active < MAX_CONCURRENT) {
    const job = /** @type {(typeof queue)[number]} */ (queue.shift());
    clearTimeout(job.timer);
    start(job.run).then(job.resolve, job.reject);
  }
}

/**
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function start(run) {
  active++;
  return run().finally(() => {
    active--;
    drain();
  });
}

/**
 * Run a TeamCity request within the concurrency limit. Waiting requests are
 * bounded in number and in time so a burst cannot pile up indefinitely.
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
function limited(run) {
  if (active < MAX_CONCURRENT) return start(run);
  if (queue.length >= MAX_QUEUED) return Promise.reject(new Error('TeamCity is busy (request queue full)'));
  return new Promise((resolve, reject) => {
    const job = {
      run,
      resolve,
      reject,
      timer: setTimeout(() => {
        const i = queue.indexOf(job);
        if (i !== -1) queue.splice(i, 1);
        reject(new Error(`TeamCity is busy (waited ${QUEUE_WAIT_MS / 1000}s for a request slot)`));
      }, QUEUE_WAIT_MS),
    };
    queue.push(job);
  });
}

/**
 * @param {string} path - Path under the TeamCity base URL, starting with `/`
 * @param {string} accept
 * @returns {Promise<Response>}
 */
function tcRequest(path, accept) {
  return limited(() => request(path, { headers: { Accept: accept } }));
}

/**
 * GET a TeamCity REST path as JSON. Prefer the typed helpers below (listBuilds, getBuild, buildChanges, and
 * failedTests / testRuns in test-history.js) to building a locator by hand.
 * @param {string} path
 * @returns {Promise<any>} parsed JSON
 */
export async function tcApi(path) {
  return (await tcRequest(path, 'application/json')).json();
}

/**
 * @param {string} path
 * @returns {Promise<string>}
 */
export async function tcFetchText(path) {
  return (await tcRequest(path, 'text/plain')).text();
}

/**
 * Encode a value for use inside a TeamCity locator. Test names routinely
 * contain locator syntax (`,` `:` `(` `)`), which makes TeamCity reject the
 * request with HTTP 400 even when URL-encoded. `$base64:` (base64url) is
 * TeamCity's escape for arbitrary values.
 * @param {string} value
 * @returns {string}
 */
export function locatorValue(value) {
  return `$base64:${Buffer.from(value, 'utf-8').toString('base64url')}`;
}

/**
 * Parse a TeamCity timestamp such as `20261029T094450+0100`.
 * @param {string | undefined} value
 * @returns {number} epoch milliseconds, or 0 when missing/unparseable
 */
export function parseTcDate(value) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})([+-]\d{2})(\d{2})$/.exec(value || '');
  if (!m) return 0;
  const [, y, mo, d, h, mi, s, tzh, tzm] = m;
  const ts = Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${tzh}:${tzm}`);
  return Number.isNaN(ts) ? 0 : ts;
}

/**
 * A time in TeamCity's own format, e.g. `20261212T130000+0000`, for locators such as `sinceDate`.
 * @param {number} sec - Unix seconds
 * @returns {string}
 */
export const tcDate = (sec) => `${new Date(sec * 1000).toISOString().replace(/[-:]|\.\d+Z$/g, '')}+0000`;

// ── Typed reads: the one place each TeamCity query and its fields are written ──

/**
 * @typedef {Object} TcBuild
 * @property {number} id
 * @property {string} [number]
 * @property {string} [status] - SUCCESS, FAILURE, UNKNOWN
 * @property {string} [statusText]
 * @property {string} [state] - queued, running, finished
 * @property {{ id?: string, name?: string }} [buildType]
 * @property {{ date?: string, user?: { name?: string } }} [triggered]
 * @property {string} [startDate]
 * @property {string} [finishDate]
 * @property {{ name?: string }} [agent]
 * @property {{ property?: Array<{ name: string, value: string }> }} [statistics]
 */
/** @typedef {{ id?: string, name?: string, projectName?: string }} TcBuildType */

const BUILD_FIELDS =
  'id,number,status,statusText,state,buildType(id,name),triggered(date,user(name)),startDate,finishDate,agent(name)';
const CONFIG_ID_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * The `buildType:(id:…)` locator part for a build configuration. Config IDs are plain names; anything else is
 * refused rather than encoded, so a model-supplied ID can never change the locator.
 * @param {string} configId
 * @returns {string}
 */
export function buildTypeLocator(configId) {
  if (!CONFIG_ID_RE.test(configId)) throw new Error(`Invalid build configuration ID: "${configId}"`);
  return `buildType:(id:${configId})`;
}

/**
 * Recent builds, newest first; only finished ones unless asked for more, so rates never count half a build.
 * @param {{ configId?: string, count?: number, status?: 'SUCCESS' | 'FAILURE', sinceSec?: number, running?: boolean }} filter -
 *   sinceSec: only builds that started at or after it (Unix seconds); running: also those not finished yet
 * @returns {Promise<TcBuild[]>}
 */
export async function listBuilds({ configId, count = 5, status, sinceSec, running = false }) {
  const locator = [
    `count:${count}`,
    configId && buildTypeLocator(configId),
    status && `status:${status}`,
    running && 'running:any',
    sinceSec !== undefined && `sinceDate:${encodeURIComponent(tcDate(sinceSec))}`,
  ]
    .filter(Boolean)
    .join(',');
  return (await tcApi(`/app/rest/builds?locator=${locator}&fields=build(${BUILD_FIELDS})`)).build || [];
}

/**
 * One build, with its statistics (for its duration).
 * @param {number} buildId
 * @returns {Promise<TcBuild>}
 */
export const getBuild = (buildId) =>
  tcApi(`/app/rest/builds/id:${buildId}?fields=${BUILD_FIELDS},statistics(property(name,value))`);

/**
 * The changes (commits) in a build, with their files.
 * @param {number} buildId
 * @returns {Promise<TcChange[]>}
 */
export async function buildChanges(buildId) {
  const fields = 'change(id,version,username,user(name),date,comment,files(file(file)))';
  return (await tcApi(`/app/rest/changes?locator=build:(id:${buildId})&fields=${fields}`)).change || [];
}

/** @returns {Promise<TcBuildType[]>} every build configuration */
export async function listBuildConfigs() {
  return (await tcApi('/app/rest/buildTypes?fields=buildType(id,name,projectName)')).buildType || [];
}

/**
 * How long a build ran, in milliseconds: its net time (without waiting for an agent or artifacts) when TeamCity
 * has it, else its total time.
 * @param {TcBuild} build
 * @returns {number | null}
 */
export function buildDurationMs(build) {
  const props = build.statistics?.property || [];
  const prop = props.find((p) => p.name === 'BuildDurationNetTime') || props.find((p) => p.name === 'BuildDuration');
  return prop ? Number.parseInt(prop.value, 10) : null;
}

/**
 * Whether a build is still running: its status is only what is known so far.
 * @param {TcBuild} build
 */
export const isRunning = (build) => build.state === 'running';

/**
 * @param {TcBuild} build
 * @returns {string} the emoji Fenix shows for a build's status
 */
export const buildStatusEmoji = (build) => {
  if (isRunning(build)) return ':hourglass_flowing_sand:';
  return build.status === 'SUCCESS' ? ':large_green_circle:' : ':red_circle:';
};

/**
 * Who started a build, or "auto" for a trigger (VCS, schedule).
 * @param {TcBuild} build
 */
export const triggeredBy = (build) => build.triggered?.user?.name || 'auto';

/**
 * Web link to a build.
 * @param {string | undefined} buildTypeId
 * @param {number | string} buildId
 * @returns {string}
 */
export function buildUrl(buildTypeId, buildId) {
  return `${TC_BASE}/buildConfiguration/${buildTypeId}/${buildId}`;
}

// ── Change (commit) helpers ──────────────────────────────────────────────

/** @typedef {{ version?: string, username?: string, user?: { name?: string }, comment?: string, files?: { file?: Array<{ file: string }> } }} TcChange */

/**
 * @param {TcChange} change
 * @returns {string}
 */
export function commitAuthor(change) {
  return change.user?.name || change.username || 'unknown';
}

/**
 * @param {TcChange} change
 * @returns {string}
 */
export function shortSha(change) {
  return (change.version || '').slice(0, 8);
}

/**
 * First line of the commit message.
 * @param {TcChange} change
 * @returns {string}
 */
export function commitTitle(change) {
  return (change.comment || '').split('\n')[0].trim();
}

/**
 * Whether a change touched any file (merge commits and empty changes do not).
 * @param {TcChange} change
 * @returns {boolean}
 */
export const hasFiles = (change) => changedFiles(change).length > 0;

/**
 * Paths of the files a change touched.
 * @param {TcChange} change
 * @returns {string[]}
 */
export function changedFiles(change) {
  return (change.files?.file || []).map((f) => f.file);
}
