import assert from 'node:assert';
import { beforeEach, describe, it } from 'node:test';

import { SessionStore } from '../../thread-context/store.js';

describe('SessionStore', () => {
  let store;

  beforeEach(() => {
    store = new SessionStore();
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
    const shortStore = new SessionStore(0);
    shortStore.setSession('C1', 'T1', 'U1', 'sid-abc');
    // Need a tiny delay to ensure Date.now() advances past the stored timestamp
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.strictEqual(shortStore.getSession('C1', 'T1', 'U1'), null);
  });

  it('evicts oldest entries when max is exceeded', () => {
    const smallStore = new SessionStore(86400, 2);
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
    const store = new SessionStore();
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, null);
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.5');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, '1.5');
    store.setSession('C1', '1.0', 'U1', 's1');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').seenTs, null);
  });
});

describe('SessionStore per person', () => {
  it("never continues one person's session for another", () => {
    const store = new SessionStore();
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
    const store = new SessionStore();
    store.addReply('C1', '1.0', 'U1', '1.6');
    assert.strictEqual(store.getKnown('C1', '1.0', 'U1').replies.size, 0, 'no session yet');
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.5');
    store.addReply('C1', '1.0', 'U1', '1.6');
    store.setSession('C1', '1.0', 'U1', 's1', null, '1.7');
    assert.deepStrictEqual([...store.getKnown('C1', '1.0', 'U1').replies], ['1.6']);
  });
});
