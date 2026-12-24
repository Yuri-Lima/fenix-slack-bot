import assert from 'node:assert';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { closeDb, db, openDb } from '../../utils/db.js';

describe('openDb', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fenix-db-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('creates the file readable by its owner only, in WAL mode, with every table', () => {
    const path = join(dir, 'new', 'fenix.db');
    const database = openDb(path);
    assert.strictEqual(statSync(path).mode & 0o777, 0o600);
    assert.strictEqual(database.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    const tables = database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name").all();
    assert.deepStrictEqual(
      tables.map((t) => t.name),
      [
        'flaky_builds',
        'flaky_imports',
        'flaky_runs',
        'flaky_tests',
        'gitlab_notes',
        'gitlab_pipelines',
        'sessions',
        'strikes',
        'usage',
        'usage_imports',
      ],
    );
    database.close();
  });

  it('migrates once: opening again keeps the data and the version', () => {
    const path = join(dir, 'again.db');
    const first = openDb(path);
    const version = first.prepare('PRAGMA user_version').get().user_version;
    first.prepare('INSERT INTO strikes (user_id, count, ts) VALUES (?, 1, 0)').run('U1');
    first.close();
    const second = openDb(path);
    assert.strictEqual(second.prepare('PRAGMA user_version').get().user_version, version);
    assert.strictEqual(second.prepare('SELECT count(*) AS n FROM strikes').get().n, 1);
    second.close();
  });

  it('runs a newer file with older code, leaving its schema alone', () => {
    const path = join(dir, 'newer.db');
    const first = openDb(path);
    const version = first.prepare('PRAGMA user_version').get().user_version;
    first.exec(`PRAGMA user_version = ${version + 5}`);
    first.close();
    const second = openDb(path);
    assert.strictEqual(second.prepare('PRAGMA user_version').get().user_version, version + 5);
    second.close();
  });
});

describe('db', () => {
  it('opens the configured database once, and again after closeDb', () => {
    const first = db();
    assert.strictEqual(db(), first);
    closeDb();
    assert.notStrictEqual(db(), first);
  });
});
