import assert from 'node:assert';
import { describe, it, mock } from 'node:test';

import { testTimelineTool } from '../../../agent/tools/flaky-tracker.js';
import { recordBuildResults } from '../../../utils/flaky-store.js';
import { shortTestName } from '../../../utils/helpers.js';

const fail = (/** @type {string} */ name) => ({ name, status: /** @type {const} */ ('FAILURE') });

describe('teamcity_test_timeline', () => {
  it('lists tests that share a short name by their full names', async () => {
    const config = 'Test_Timeline_SameName';
    const product = 'products.cy.ts: Intrastat Product Roundtrip: persists the commodity code';
    const variant = 'variants.cy.ts: Intrastat Variant Roundtrip: persists the commodity code';
    const other = 'orders.cy.ts: Orders: persists the commodity code on the order';
    recordBuildResults(config, 1, '1', [fail(product), fail(variant), fail(other)], shortTestName);

    const r = await testTimelineTool.handler({ config_id: config, test_name: 'persists the commodity code' }, {});
    const text = r.content[0].text;
    assert.ok(text.includes(`\`${product}\``), text);
    assert.ok(text.includes(`\`${variant}\``), text);
    assert.ok(text.includes('`persists the commodity code on the order`'), text);
    assert.ok(text.includes('Pass one of these names'), text);
  });

  it('takes a listed name back: a full name, or a short name only one test has', async () => {
    const config = 'Test_Timeline_PassBack';
    const product = 'products.cy.ts: Intrastat Product Roundtrip: persists the commodity code';
    const longer = 'orders.cy.ts: Orders: persists the commodity code on the order';
    recordBuildResults(config, 1, '1', [fail(product), fail(longer)], shortTestName);
    const fetch = mock.method(globalThis, 'fetch', async () => new Response('{"testOccurrence":[]}'));
    try {
      for (const name of [product, 'persists the commodity code']) {
        const r = await testTimelineTool.handler({ config_id: config, test_name: name }, {});
        assert.ok(!r.content[0].text.includes('Multiple matches'), r.content[0].text);
      }
    } finally {
      fetch.mock.restore();
    }
  });
});
