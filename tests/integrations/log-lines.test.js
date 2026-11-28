import assert from 'node:assert';
import { describe, it } from 'node:test';

import {
  groupLogLines,
  logPattern,
  patternOfReadable,
  totalLines,
  volumeByService,
} from '../../integrations/log-lines.js';
import { firstValue, instance, q, re } from '../../integrations/promql.js';

describe('log lines', () => {
  it('keeps the same error from two services apart, and counts each', () => {
    const line = (/** @type {number} */ n) => `2026-11-28T10:00:0${n}Z ERROR pool exhausted after ${n} ms`;
    const { read, groups } = groupLogLines([
      {
        stream: { service: 'api' },
        values: [
          ['1000000000000000000', line(1)],
          ['1000000001000000000', line(2)],
        ],
      },
      { stream: { service: 'worker' }, values: [['1000000002000000000', line(3)]] },
    ]);
    assert.strictEqual(read, 3);
    assert.deepStrictEqual(
      groups.map((g) => [g.service, g.count, g.problem]),
      [
        ['api', 2, true],
        ['worker', 1, true],
      ],
    );
    assert.strictEqual(groups[0].sample, 'ERROR pool exhausted after 2 ms', 'the latest line, made readable');
    assert.strictEqual(groups[0].pattern, patternOfReadable(groups[0].sample));
    assert.strictEqual(logPattern(line(5)), 'ERROR pool exhausted after <n> ms');
  });

  it('reads per-service volume', () => {
    const byService = volumeByService([
      { metric: { service: 'api' }, value: [0, '12.4'] },
      { metric: {}, value: [0, '3'] },
    ]);
    assert.deepStrictEqual(byService, { api: 12, unknown: 3 });
    assert.strictEqual(totalLines(byService), 15);
    assert.deepStrictEqual(volumeByService(null), {});
  });
});

describe('promql', () => {
  it('escapes values and reads the first sample', () => {
    assert.strictEqual(q('a"b\\c'), 'a\\"b\\\\c');
    assert.strictEqual(re('web.01'), 'web\\\\.01');
    assert.strictEqual(instance('alpha'), 'instance="alpha"');
    assert.strictEqual(firstValue([{ metric: {}, value: [0, '4'] }]), 4);
    assert.strictEqual(firstValue([]), null);
  });
});
