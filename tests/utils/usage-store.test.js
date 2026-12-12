import assert from 'node:assert';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { localDay, monthKey } from '../../utils/time.js';
import {
  importUsageLogs,
  monthToDate,
  pruneOldMonths,
  readMonth,
  readRange,
  recordUsage,
  ruleBasedRun,
  spendByUser,
  totalTokens,
} from '../../utils/usage-store.js';

// Tests run on an in-memory database of their own (the fixture's `database`); old months keep these tests away from
// the current month's totals.
const dir = mkdtempSync(join(tmpdir(), 'fenix-usage-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const agentRun = (ts, costUsd = 0.05) => ({
  ts,
  kind: 'agent',
  outcome: 'ok',
  userId: 'U0OWNER',
  models: { 'claude-test-1': { input: 100, output: 50, cacheRead: 1000, cacheWrite: 10, costUsd } },
  costUsd,
  turns: 2,
  durationMs: 4000,
  tools: { teamcity_list_builds: 1 },
});

describe('usage store', () => {
  it('names monthly files by UTC month', () => {
    assert.strictEqual(monthKey(new Date('2026-11-30T23:30:00Z')), '2026-11');
    assert.strictEqual(monthKey(new Date('2026-12-01T00:30:00Z')), '2026-12');
  });

  it('keeps each run in its month and reads a range across months', () => {
    recordUsage(agentRun('2003-05-31T23:59:00Z'));
    recordUsage(agentRun('2003-06-01T00:01:00Z'));
    recordUsage({ ...ruleBasedRun('grafana', 'Disk', Date.now()), ts: '2003-06-02T10:00:00Z' });
    assert.strictEqual(readMonth('2003-05').length, 1);
    assert.strictEqual(readMonth('2003-06').length, 2);
    const june = readRange(new Date('2003-06-01T00:00:00Z'), new Date('2003-06-30T23:59:59Z'));
    assert.deepStrictEqual(
      june.map((r) => r.kind),
      ['agent', 'grafana'],
    );
  });

  it('imports the old JSONL logs once, skipping a half-written line, and keeps each file as a backup', () => {
    writeFileSync(
      join(dir, '2002-02.jsonl'),
      `${JSON.stringify(agentRun('2002-02-01T00:00:00Z'))}\n${JSON.stringify(agentRun('2002-02-03T00:00:00Z'))}\n{"ts":"2002-02-0`,
    );
    writeFileSync(join(dir, 'billed.json'), '{}');
    assert.strictEqual(importUsageLogs(dir), 2);
    assert.strictEqual(readMonth('2002-02').length, 2);
    assert.ok(existsSync(join(dir, '2002-02.jsonl.imported')));
    assert.ok(existsSync(join(dir, 'billed.json')), 'only monthly logs are touched');

    // A crash between the import and the rename leaves the file; the month is not imported twice
    writeFileSync(join(dir, '2002-02.jsonl'), `${JSON.stringify(agentRun('2002-02-01T00:00:00Z'))}\n`);
    assert.strictEqual(importUsageLogs(dir), 0);
    assert.strictEqual(readMonth('2002-02').length, 2);
  });

  it('deletes runs older than the retention window', () => {
    recordUsage(agentRun('2001-01-15T00:00:00Z'));
    const removed = pruneOldMonths('2026-11');
    assert.ok(removed.includes('2001-01'));
    assert.strictEqual(readMonth('2001-01').length, 0);
    assert.strictEqual(readMonth('2003-06').length, 0, 'retention is 12 months');
  });

  it('counts every token kind and keeps month-to-date totals for agent runs only', () => {
    assert.strictEqual(totalTokens(agentRun('2003-01-01T00:00:00Z')), 1160);
    const before = monthToDate();
    recordUsage(agentRun(new Date().toISOString(), 0.25));
    recordUsage(ruleBasedRun('teamcity', 'Build', Date.now()));
    const after = monthToDate();
    assert.strictEqual(after.runs, before.runs + 1);
    assert.strictEqual(after.tokens, before.tokens + 1160);
    assert.ok(Math.abs(after.costUsd - before.costUsd - 0.25) < 1e-9);
  });

  it('names local days in config.timeZone (UTC in tests)', () => {
    assert.strictEqual(localDay(new Date('2026-11-30T23:30:00Z')), '2026-11-30');
  });

  it("adds each agent reply to its person's spend for the month and the day", () => {
    const id = 'U0STORE';
    assert.strictEqual(spendByUser().get(id), undefined);
    recordUsage({ ...agentRun(new Date().toISOString(), 0.4), userId: id });
    recordUsage({ ...agentRun(new Date().toISOString(), 0.1), userId: id });
    recordUsage({ ...agentRun('2003-07-01T00:00:00Z', 9), userId: id });
    const mine = /** @type {{ monthUsd: number, dayUsd: number }} */ (spendByUser().get(id));
    assert.ok(Math.abs(mine.monthUsd - 0.5) < 1e-9);
    assert.ok(Math.abs(mine.dayUsd - 0.5) < 1e-9);
  });
});
