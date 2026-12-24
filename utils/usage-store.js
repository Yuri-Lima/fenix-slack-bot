import { readdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { config, resolvePath } from '../config.js';
import { db, transaction } from './db.js';
import { errorText } from './helpers.js';
import { localDay, monthKey, monthStart, parseLocalTime } from './time.js';

// Usage log: one row per Fenix run (agent replies, Grafana and TeamCity analyses) in the usage table of Fenix's
// database (utils/db.js). Rows older than config.usage.retentionMonths are deleted when a new month starts. Message
// text is never stored. Logs written before the database (data/usage/YYYY-MM.jsonl) are imported once at start.

/** Where the monthly JSONL logs were kept before the database; read only to import them. */
const USAGE_DIR = join(resolvePath(config.dataDir), 'usage');

/**
 * @typedef {Object} ModelTokens
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} cacheWrite
 * @property {number} costUsd
 */

/**
 * @typedef {Object} UsageRecord
 * @property {string} ts - ISO time the run finished
 * @property {'agent' | 'grafana' | 'teamcity' | 'gitlab' | 'mcp'} kind - mcp: a tool call from Claude Code (its tokens are Claude Code's, not Fenix's)
 * @property {'ok' | 'error' | 'timeout' | 'busy' | 'budget'} outcome - budget: refused by a spending limit (no model call)
 * @property {string} [userId]
 * @property {string} [userName]
 * @property {'dm' | 'channel'} [where]
 * @property {Record<string, ModelTokens>} models - Per model ID; empty for runs without an LLM
 * @property {number} costUsd - This reply's cost (for a resumed thread, without the earlier replies)
 * @property {number} turns
 * @property {number} durationMs
 * @property {Record<string, number>} tools - Tool name -> calls
 * @property {boolean} [resumed] - Continued an existing thread conversation
 * @property {string} [error] - Short error label, e.g. error_max_turns
 * @property {string} [subject] - Non-content label for analyses, e.g. the alert rule
 */

/**
 * Delete runs older than the retention window, and the JSONL backups of the months they were in.
 * @param {string} currentMonth
 * @returns {string[]} months removed
 */
export function pruneOldMonths(currentMonth) {
  const [y, m] = currentMonth.split('-').map(Number);
  const oldestKept = monthKey(new Date(Date.UTC(y, m - config.usage.retentionMonths, 1)));
  const cutoff = `${oldestKept}-01T00:00:00.000Z`;
  const removed = /** @type {Array<{ month: string }>} */ (
    db().prepare('SELECT DISTINCT substr(ts, 1, 7) AS month FROM usage WHERE ts < ? ORDER BY month').all(cutoff)
  ).map((r) => r.month);
  db().prepare('DELETE FROM usage WHERE ts < ?').run(cutoff);
  for (const file of jsonlFiles('.jsonl.imported')) if (file.month < oldestKept) unlinkSync(file.path);
  return removed;
}

/**
 * The one way Fenix builds the usage record of a run that spent no model tokens: rule-based analyses, MCP calls,
 * and agent or translation runs that stopped before the model (busy, over budget) or failed at it. Fields given
 * win; tokens, cost, turns and tools are zero.
 * @param {Omit<Partial<UsageRecord>, 'ts'> & { kind: UsageRecord['kind'], startedAt: number }} fields -
 *   startedAt: Date.now() when the run began
 * @returns {Omit<UsageRecord, 'ts'>}
 */
export function noModelRun({ startedAt, ...fields }) {
  return {
    outcome: 'ok',
    models: {},
    costUsd: 0,
    turns: 0,
    durationMs: Date.now() - startedAt,
    tools: {},
    ...fields,
  };
}

/**
 * Usage record for a rule-based analysis (no LLM, so no tokens or cost).
 * @param {'grafana' | 'teamcity' | 'gitlab' | 'mcp'} kind
 * @param {string} subject - Non-content label, e.g. the alert rule, build configuration, or tool name
 * @param {number} startedAt - Date.now() when the analysis began
 * @returns {Omit<UsageRecord, 'ts'>}
 */
export const ruleBasedRun = (kind, subject, startedAt) => noModelRun({ kind, subject, startedAt });

/**
 * Where a run happened, for the usage report: a DM, or a channel (and its threads).
 * @param {string | undefined} channelId
 * @returns {'dm' | 'channel' | undefined} undefined when it was neither (a modal)
 */
export const whereOf = (channelId) => (channelId ? (channelId.startsWith('D') ? 'dm' : 'channel') : undefined);

/** Sum of tokens across all models of a record. */
export function totalTokens(/** @type {UsageRecord} */ r) {
  return Object.values(r.models).reduce((sum, t) => sum + t.input + t.output + t.cacheRead + t.cacheWrite, 0);
}

/** The month pruneOldMonths() last ran for. */
let prunedMonth = '';

/**
 * Add one run to the log. A failure is logged, never thrown: a run is never lost to its own bookkeeping.
 * @param {Omit<UsageRecord, 'ts'> & { ts?: string }} record
 * @returns {void}
 */
export function recordUsage(record) {
  const full = /** @type {UsageRecord} */ ({ ...record, ts: new Date(record.ts ?? Date.now()).toISOString() });
  try {
    const month = monthKey(new Date());
    if (prunedMonth !== month) {
      pruneOldMonths(month);
      prunedMonth = month;
    }
    insert(full);
  } catch (e) {
    console.error(`Usage log write failed: ${errorText(e)}`);
  }
}

/** @param {UsageRecord} r */
function insert(r) {
  db()
    .prepare('INSERT INTO usage (ts, kind, outcome, user_id, cost_usd, tokens, record) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(r.ts, r.kind, r.outcome, r.userId ?? null, r.costUsd, totalTokens(r), JSON.stringify(r));
}

/**
 * Agent totals for the current month (UTC).
 * @returns {{ month: string, runs: number, tokens: number, costUsd: number }}
 */
export function monthToDate() {
  const month = monthKey(new Date());
  const row = /** @type {{ runs: number, tokens: number, costUsd: number }} */ (
    db()
      .prepare(
        `SELECT count(*) AS runs, coalesce(sum(tokens), 0) AS tokens, coalesce(sum(cost_usd), 0) AS costUsd
         FROM usage WHERE kind = 'agent' AND ts >= ?`,
      )
      .get(monthStart(new Date()).toISOString())
  );
  return { month, ...row };
}

/**
 * What each person's agent replies cost this month (UTC) and today (config.timeZone).
 * @returns {Map<string, { monthUsd: number, dayUsd: number }>} Slack user ID -> spend
 */
export function spendByUser() {
  const now = new Date();
  const today = /** @type {number} */ (parseLocalTime(`${localDay(now)} 00:00`)) * 1000;
  const from = Math.min(monthStart(now).getTime(), today);
  const rows = /** @type {Array<{ person: string, monthUsd: number, dayUsd: number }>} */ (
    db()
      .prepare(
        `SELECT coalesce(user_id, 'unknown') AS person,
           sum(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) AS monthUsd,
           sum(CASE WHEN ts >= ? THEN cost_usd ELSE 0 END) AS dayUsd
         FROM usage WHERE kind = 'agent' AND ts >= ? GROUP BY person`,
      )
      .all(monthStart(now).toISOString(), new Date(today).toISOString(), new Date(from).toISOString())
  );
  return new Map(rows.map(({ person, monthUsd, dayUsd }) => [person, { monthUsd, dayUsd }]));
}

/**
 * All records of one month (UTC).
 * @param {string} month
 * @returns {UsageRecord[]}
 */
export function readMonth(month) {
  const from = new Date(`${month}-01T00:00:00.000Z`);
  return select('ts >= ? AND ts < ?', from.toISOString(), monthStart(from, 1).toISOString());
}

/**
 * Records between two times, both included, oldest first.
 * @param {Date} from
 * @param {Date} to
 * @returns {UsageRecord[]}
 */
export function readRange(from, to) {
  return select('ts >= ? AND ts <= ?', from.toISOString(), to.toISOString());
}

/**
 * @param {string} where
 * @param {...string} params
 * @returns {UsageRecord[]}
 */
function select(where, ...params) {
  const rows = /** @type {Array<{ record: string }>} */ (
    db()
      .prepare(`SELECT record FROM usage WHERE ${where} ORDER BY ts, id`)
      .all(...params)
  );
  return rows.map((r) => JSON.parse(r.record));
}

/**
 * The JSONL log files in `dir` with this ending, by month.
 * @param {string} ending
 * @param {string} [dir]
 * @returns {Array<{ month: string, path: string }>}
 */
function jsonlFiles(ending, dir = USAGE_DIR) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((f) => /^\d{4}-\d{2}\./.test(f) && f.slice(7) === ending)
    .sort()
    .map((f) => ({ month: f.slice(0, 7), path: join(dir, f) }));
}

/**
 * Import the monthly JSONL logs written before the database, once: each month in one transaction, its file then
 * kept as `<month>.jsonl.imported` until the month leaves the retention window. Unreadable lines (a half-written last
 * line after a crash) are skipped.
 * @param {string} [dir]
 * @returns {number} runs imported
 */
export function importUsageLogs(dir = USAGE_DIR) {
  let imported = 0;
  for (const { month, path } of jsonlFiles('.jsonl', dir)) {
    const done = db().prepare('SELECT 1 FROM usage_imports WHERE month = ?').get(month);
    if (!done) {
      const records = readFileSync(path, 'utf-8')
        .split('\n')
        .flatMap((line) => {
          try {
            const r = line ? JSON.parse(line) : null;
            // A line without a time it can be filed under is left out, like one that does not parse
            return r && Number.isFinite(Date.parse(r.ts)) ? [r] : [];
          } catch {
            return [];
          }
        });
      transaction(db(), () => {
        for (const r of records) insert({ ...r, ts: new Date(r.ts).toISOString() });
        db().prepare('INSERT INTO usage_imports (month) VALUES (?)').run(month);
      });
      imported += records.length;
    }
    renameSync(path, `${path}.imported`);
  }
  return imported;
}
