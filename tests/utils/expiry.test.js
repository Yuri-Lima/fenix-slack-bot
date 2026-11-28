import assert from 'node:assert';
import { describe, it } from 'node:test';

import { dropExpired, isActive, parseEnd, untilEnd } from '../../utils/expiry.js';

// Tests run with config.timeZone UTC
const now = new Date('2026-11-20T10:00:00Z');
const at = (/** @type {string} */ text, d = now) => {
  const r = parseEnd(text, d);
  return 'until' in r ? r.until.toISOString() : r.error;
};

describe('parseEnd', () => {
  it('reads days through their end, times, the end of the month and durations', () => {
    assert.strictEqual(at('2026-11-20'), '2026-11-21T00:00:00.000Z');
    assert.strictEqual(at('2026-11-20 18:30'), '2026-11-20T18:30:00.000Z');
    assert.strictEqual(at('end of month'), '2026-12-01T00:00:00.000Z');
    assert.strictEqual(at('This month'), '2026-12-01T00:00:00.000Z');
    assert.strictEqual(at('end of the month', new Date('2026-12-05T10:00:00Z')), '2027-01-01T00:00:00.000Z');
    assert.strictEqual(at('4h'), '2026-11-20T14:00:00.000Z');
    assert.strictEqual(at('1mo'), '2026-12-20T10:00:00.000Z');
  });

  it('refuses past, impossible and unknown ends', () => {
    assert.match(at('2026-11-19'), /the end of Thu 19 Nov \(UTC\) has already passed/);
    assert.match(at('2026-02-30'), /is not a day like/);
    assert.match(at('next week'), /is not a day like/);
    assert.match(at('0h'), /is not a day like/);
  });
});

describe('isActive and untilEnd', () => {
  it('treats a day as through its end and an instant as exact; no until lasts until removed', () => {
    assert.strictEqual(untilEnd('2026-11-30')?.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.strictEqual(isActive({ until: '2026-11-20' }, now), true);
    assert.strictEqual(isActive({ until: '2026-11-19' }, now), false);
    assert.strictEqual(isActive({ until: '2026-11-20T09:00:00.000Z' }, now), false);
    assert.strictEqual(isActive({ until: null }, now), true);
    assert.strictEqual(isActive(undefined, now), false);
  });
});

describe('dropExpired', () => {
  it('drops expired entries from a Map or an object, with cleanup', () => {
    const map = new Map([
      ['a', 1],
      ['b', 5],
    ]);
    const dropped = [];
    assert.strictEqual(
      dropExpired(
        map,
        (v) => v < 3,
        (v) => dropped.push(v),
      ),
      true,
    );
    assert.deepStrictEqual([...map.keys()], ['b']);
    assert.deepStrictEqual(dropped, [1]);
    const table = { x: { expiresAt: 1 }, y: { expiresAt: 9 } };
    dropExpired(table, (t) => t.expiresAt < 5);
    assert.deepStrictEqual(Object.keys(table), ['y']);
    assert.strictEqual(
      dropExpired(table, () => false),
      false,
    );
  });
});
