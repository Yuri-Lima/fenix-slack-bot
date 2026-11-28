import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { cachedFor } from '../../utils/cache.js';

describe('cachedFor', () => {
  it('shares one load between callers and reuses it until the TTL passes', async () => {
    const load = mock.fn(async () => 'value');
    const get = cachedFor(60_000, load);
    assert.deepStrictEqual(await Promise.all([get(), get(), get()]), ['value', 'value', 'value']);
    assert.strictEqual(load.mock.callCount(), 1);
    const later = Date.now() + 61_000;
    const now = mock.method(Date, 'now', () => later);
    try {
      await get();
      assert.strictEqual(load.mock.callCount(), 2);
    } finally {
      now.mock.restore();
    }
  });

  it('does not keep a failed load', async () => {
    let fail = true;
    const get = cachedFor(60_000, async () => {
      if (fail) throw new Error('down');
      return 'ok';
    });
    await assert.rejects(get(), /down/);
    fail = false;
    assert.strictEqual(await get(), 'ok');
  });
});
