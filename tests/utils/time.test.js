import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  clock,
  DAY_MS,
  DAY_SEC,
  dateLabel,
  dayLabel,
  endLabel,
  localDay,
  monthKey,
  monthStart,
  nowSec,
  utcDay,
  utcMidnight,
} from '../../utils/time.js';

// Tests run with config.timeZone UTC (tests/fixtures/fenix.config.json)
const at = new Date('2026-11-28T21:45:10Z');
const sec = at.getTime() / 1000;

describe('time keys', () => {
  it('builds UTC day and month keys, midnights and month starts', () => {
    assert.strictEqual(utcDay(at), '2026-11-28');
    assert.strictEqual(monthKey(at), '2026-11');
    assert.strictEqual(utcMidnight(at).toISOString(), '2026-11-28T00:00:00.000Z');
    assert.strictEqual(monthStart(at).toISOString(), '2026-11-01T00:00:00.000Z');
    assert.strictEqual(monthStart(at, -1).toISOString(), '2026-10-01T00:00:00.000Z');
    assert.strictEqual(monthStart(at, 2).toISOString(), '2027-01-01T00:00:00.000Z');
    assert.strictEqual(DAY_MS, DAY_SEC * 1000);
    assert.ok(Math.abs(nowSec() - Date.now() / 1000) < 1);
  });
});

describe('time labels', () => {
  it('formats in config.timeZone, or in a person’s own zone', () => {
    assert.strictEqual(localDay(at), '2026-11-28');
    assert.strictEqual(clock(sec), '21:45');
    assert.strictEqual(clock(sec, { seconds: true }), '21:45:10');
    assert.strictEqual(clock(sec, { timeZone: 'Europe/Berlin' }), '22:45');
    assert.strictEqual(dayLabel(sec), 'Sat 28 Nov');
    assert.strictEqual(dayLabel(sec, { year: true, timeZone: 'Asia/Tokyo' }), 'Sun, 29 Nov 2026');
    assert.strictEqual(dateLabel(new Date('2026-12-01T12:00:00Z'), { month: 'long' }), '1 December');
    assert.strictEqual(dateLabel(new Date('2026-11-30T12:00:00Z')), '30 Nov');
  });

  it('says "the end of" a day for a midnight end', () => {
    assert.strictEqual(endLabel(new Date('2026-11-29T00:00:00Z')), 'the end of Sat 28 Nov (UTC)');
    assert.strictEqual(endLabel(at), 'Sat 28 Nov 21:45 (UTC)');
  });
});
