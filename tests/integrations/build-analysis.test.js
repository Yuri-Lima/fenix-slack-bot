import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

/** Builds whose changes were asked for, in order. @type {number[]} */
const asked = [];
mock.module('../../integrations/teamcity.js', {
  namedExports: {
    getBuild: async () => ({ id: 100, statusText: 'Tests failed' }),
    listBuilds: async () => [],
    tcFetchText: async () => '',
    hasFiles: () => true,
    changedFiles: (/** @type {any} */ c) => c.files,
    buildChanges: async (/** @type {number} */ id) => {
      asked.push(id);
      await new Promise((resolve) => setImmediate(resolve));
      return id === 100 ? [] : [{ files: [`src/${id}.ts`] }];
    },
  },
});
mock.module('../../integrations/test-history.js', {
  namedExports: {
    classifyTest: () => 'new',
    getTestHistory: async () => ({ rate: 0, total: 0 }),
    failedTests: async () => ({
      tests: [
        { name: 'a: one', newFailure: true },
        { name: 'b: two', newFailure: true },
      ],
      infraKills: [],
    }),
    // Both tests failed in the same two past builds
    testRuns: async () => [{ build: { id: 7 } }, { build: { id: 8 } }],
  },
});
const { analyzeBuild } = await import('../../integrations/build-analysis.js');

describe('analyzeBuild', () => {
  it('fetches a past build shared by several failing tests once, and counts it for each', async () => {
    const { historicalFileFreq } = await analyzeBuild(100, 'Main_E2e');
    assert.deepStrictEqual(
      asked.filter((id) => id !== 100),
      [7, 8],
    );
    assert.deepStrictEqual(
      [...historicalFileFreq],
      [
        ['src/7.ts', 2],
        ['src/8.ts', 2],
      ],
    );
  });
});
