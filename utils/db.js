import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config, resolvePath } from '../config.js';

// The one way Fenix keeps state that must survive a restart in SQLite: one file in data/ (config.database, 0600),
// opened once, in WAL mode, its schema brought up to date by MIGRATIONS when it opens. Small stores read whole stay
// JSON files (utils/json-file.js). Never store message text here.

/**
 * Each entry brings the schema one version further (PRAGMA user_version). Only ever append: a migration that has
 * shipped is never changed, and migrations only add, so older code still runs on a newer file.
 */
const MIGRATIONS = [
  // Agent sessions, one per person in a thread (thread-context/store.js). updated_at: epoch ms of the last reply;
  // totals: the session's running usage (JSON); replies: ts of the replies it wrote (JSON array).
  `CREATE TABLE sessions (
    channel_id TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    totals TEXT,
    seen_ts TEXT,
    replies TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (channel_id, thread_ts, user_id)
  );
  CREATE INDEX sessions_updated_at ON sessions (updated_at);`,
  // Input guard strikes (utils/input-guard.js). ts: epoch ms of the last strike.
  `CREATE TABLE strikes (
    user_id TEXT PRIMARY KEY,
    count INTEGER NOT NULL,
    ts INTEGER NOT NULL
  );`,
  // The usage log, one row per run (utils/usage-store.js): the record as JSON, and what reports and budgets filter or
  // add up as columns. ts: ISO time the run finished. usage_imports: months already read from the old JSONL files.
  `CREATE TABLE usage (
    id INTEGER PRIMARY KEY,
    ts TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    user_id TEXT,
    cost_usd REAL NOT NULL,
    tokens INTEGER NOT NULL,
    record TEXT NOT NULL
  );
  CREATE INDEX usage_ts ON usage (ts);
  CREATE INDEX usage_kind_ts ON usage (kind, ts);
  CREATE TABLE usage_imports (month TEXT PRIMARY KEY);`,
  // The failure log per build configuration (utils/flaky-store.js): the builds TeamCity reported (ts: epoch ms they
  // were recorded), each test's short name, and each test's runs. flaky_imports: configs already read from the old
  // JSON files.
  `CREATE TABLE flaky_builds (
    config_id TEXT NOT NULL,
    build_id INTEGER NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (config_id, build_id)
  );
  CREATE TABLE flaky_tests (
    config_id TEXT NOT NULL,
    name TEXT NOT NULL,
    short_name TEXT NOT NULL,
    PRIMARY KEY (config_id, name)
  );
  CREATE TABLE flaky_runs (
    config_id TEXT NOT NULL,
    name TEXT NOT NULL,
    build_id INTEGER NOT NULL,
    build_number TEXT,
    status TEXT NOT NULL,
    ts INTEGER NOT NULL,
    PRIMARY KEY (config_id, name, build_id)
  );
  CREATE INDEX flaky_runs_ts ON flaky_runs (config_id, ts);
  CREATE TABLE flaky_imports (config_id TEXT PRIMARY KEY);`,
  // GitLab pipelines people were told about (utils/gitlab-notify-store.js). state: 'failing' or 'passing' (not everyone told
  // yet), 'failed' or 'passed'; jobs: the failed ones' names (JSON); messages: where
  // it was told, as JSON [{ to, channel, ts }]; updated_at: epoch ms. gitlab_notes: single values by name.
  `CREATE TABLE gitlab_pipelines (
    id INTEGER PRIMARY KEY,
    state TEXT NOT NULL,
    jobs TEXT NOT NULL,
    messages TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE gitlab_notes (name TEXT PRIMARY KEY, value TEXT NOT NULL);`,
];

/**
 * Open a database and bring its schema up to date; a file is created 0600 with its folder.
 * @param {string} path - a file, or ':memory:'
 * @returns {DatabaseSync}
 */
export function openDb(path) {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
    closeSync(openSync(path, 'a', 0o600));
  }
  const database = new DatabaseSync(path);
  database.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  const { user_version: version } = /** @type {{ user_version: number }} */ (
    database.prepare('PRAGMA user_version').get()
  );
  for (let v = version; v < MIGRATIONS.length; v++) {
    transaction(database, () => database.exec(`${MIGRATIONS[v]} PRAGMA user_version = ${v + 1};`));
  }
  return database;
}

/**
 * Run `work` in one transaction: all of it is kept, or none.
 * @template T
 * @param {DatabaseSync} database
 * @param {() => T} work
 * @returns {T}
 */
export function transaction(database, work) {
  database.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    database.exec('COMMIT');
    return result;
  } catch (e) {
    database.exec('ROLLBACK');
    throw e;
  }
}

/** @type {DatabaseSync | null} */
let shared = null;

/**
 * Fenix's database, opened on first use.
 * @returns {DatabaseSync}
 */
export function db() {
  shared ??= openDb(config.database === ':memory:' ? ':memory:' : join(resolvePath(config.dataDir), config.database));
  return shared;
}

/** Close Fenix's database (shutdown); the next db() opens it again. */
export function closeDb() {
  shared?.close();
  shared = null;
}
