import assert from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { SessionStore } from '../../thread-context/store.js';
import { openDb } from '../../utils/db.js';

/** A store on its own empty database. */
const freshStore = (ttl = undefined, max = undefined) => new SessionStore(ttl, max, openDb(':memory:'));

describe('SessionStore', () => {
  let store;

  beforeEach(() => {
    store = freshStore();
  });

  it('stores and retrieves a session', () => {
    store.setSession('C1', 'T1', 'U1', 'sid-abc');
    assert.strictEqual(store.getSession('C1', 'T1', 'U1'), 'sid-abc');
  });

  it("keeps a thread's running usage totals with its session", () => {
    const totals = { models: {}, costUsd: 0.31 };
    store.setSession('C1', 'T1', 'U1', 'sid-abc', totals);
    assert.deepStrictEqual(store.getTotals('C1', 'T1', 'U1'), totals);
    store.setSession('C1', 'T2', 'U1', 'sid-def');
    assert.strictEqual(store.getTotals('C1', 'T2', 'U1'), null);
    assert.strictEqual(store.getTotals('C1', 'T99', 'U1'), null);
  });

  it('returns null for missing key', () => {
    assert.strictEqual(store.getSession('C1', 'T99', 'U1'), null);
  });

  it('keeps different threads independent', () => {
    store.setSession('C1', 'T1', 'U1', 'sid-1');
    store.setSession('C1', 'T2', 'U1', 'sid-2');
    assert.strictEqual(store.getSession('C1', 'T1', 'U1'), 'sid-1');
    assert.strictEqual(store.getSession('C1', 'T2', 'U1'), 'sid-2');
  });

  it('expires entries after TTL', async () => {
    const shortStore = freshStore(0);
    shortStore.setSession('C1', 'T1', 'U1', 'sid-abc');
    // Need a tiny delay to ensure Date.now() advances past the stored timestamp
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(shortStore.getSession('C1', 'T1', 'U1'), null);
  });

  it('evicts oldest entries when max is exceeded', () => {
    const smallStore = freshStore(86400, 2);
    smallStore.setSession('C1', 'T1', 'U1', 'sid-1');
    smallStore.setSession('C1', 'T2', 'U1', 'sid-2');
    smallStore.setSession('C1', 'T3', 'U1', 'sid-3');
    assert.strictEqual(smallStore.getSession('C1', 'T1', 'U1'), null);
    assert.strictEqual(smallStore.getSession('C1', 'T2', 'U1'), 'sid-2');
    assert.strictEqual(smallStore.getSession('C1', 'T3', 'U1'), 'sid-3');
  });

  it('overwrites existing key', () => {
    store.setSession('C1', 'T1', 'U1', 'sid-old');
    store.setSession('C1', 'T1', 'U1', 'sid-new');
    assert.strictEqual(store.getSession('C1', 'T1', 'U1'), 'sid-new');
  });
});

describe('SessionStore seenTs', () => {
  it('remembers the last question a thread session answered', () => {
    const store = freshStore();
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, null);
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.5');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, '1.5');
    store.setSession('C1', '1.0', 'U1', 's1');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, null);
  });
});

describe('SessionStore per person', () => {
  it("never continues one person's session for another", () => {
    const store = freshStore();
    store.setSession('C1', '1.0', 'U0OWNER', 'owner-session');
    assert.strictEqual(store.getSession('C1', '1.0', 'U0ALLOWED'), null);
    store.setSession('C1', '1.0', 'U0ALLOWED', 'allowed-session');
    assert.strictEqual(store.getSession('C1', '1.0', 'U0OWNER'), 'owner-session');
    store.setSession('C1', '1.01', 'U0OWNER', 'other-thread');
    store.deleteSession('C1', '1.0');
    assert.strictEqual(store.getSession('C1', '1.0', 'U0OWNER'), null);
    assert.strictEqual(store.getSession('C1', '1.0', 'U0ALLOWED'), null);
    assert.strictEqual(store.getSession('C1', '1.01', 'U0OWNER'), 'other-thread');
  });

  it('remembers the replies a session wrote', () => {
    const store = freshStore();
    store.addReply('C1', '1.0', 'U1', '1.6');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').replies.size, 0, 'no session yet');
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.5');
    store.addReply('C1', '1.0', 'U1', '1.6');
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.7');
    assert.deepStrictEqual([...store.getKnown('C1', '1.0', 'U1').replies], ['1.6']);
  });
});

describe('SessionStore across a restart', () => {
  it('keeps sessions, totals and replies in the database file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fenix-db-'));
    try {
      const path = join(dir, 'fenix.db');
      const before = openDb(path);
      const first = new SessionStore(undefined, undefined, before);
      first.setSession('C1', '1.0', 'U1', 's1', { models: {}, costUsd: 0.2 }, '1.5');
      first.addReply('C1', '1.0', 'U1', '1.6');
      before.close();

      const after = new SessionStore(undefined, undefined, openDb(path));
      assert.strictEqual(after.getSession('C1', '1.0', 'U1'), 's1');
      assert.deepStrictEqual(after.getTotals('C1', '1.0', 'U1'), { models: {}, costUsd: 0.2 });
      assert.deepStrictEqual(after.getKnown('C1', '1.0', 'U1'), { seenTs: '1.5', replies: new Set(['1.6']) });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts an expired session over without its old replies', async () => {
    const store = freshStore(0.01);
    store.setSession('C1', '1.0', 'U1', 's1');
    store.addReply('C1', '1.0', 'U1', '1.6');
    await new Promise((resolve) => setTimeout(resolve, 20));
    store.setSession('C1', '1.0', 'U1', 's2');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').replies.size, 0);
  });
});
