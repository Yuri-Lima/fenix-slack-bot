import assert from 'node:assert';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { after, describe, it } from 'node:test';

import { flushJsonWrites, jsonStore, readJsonFile, writeJsonFileQueued } from '../../utils/json-file.js';

const dir = new URL(`../.data/json-file-${process.hrtime.bigint().toString(36)}/`, import.meta.url).pathname;
after(() => rmSync(dir, { recursive: true, force: true }));

describe('jsonStore', () => {
  it('starts from the empty value, writes through, and reads the file only once', () => {
    const path = `${dir}store.json`;
    const store = jsonStore(path, () => /** @type {string[]} */ ([]), { key: 'items' });
    assert.deepStrictEqual(store.get(), []);
    store.set(['a']);
    assert.deepStrictEqual(readJsonFile(path, null), { items: ['a'] });
    writeFileSync(path, JSON.stringify({ items: ['changed on disk'] }));
    assert.deepStrictEqual(store.get(), ['a'], 'served from memory');
    store.get().push('b');
    store.save();
    assert.deepStrictEqual(readJsonFile(path, null), { items: ['a', 'b'] });
  });

  it('applies the file mode', () => {
    const path = `${dir}secret.json`;
    jsonStore(path, () => ({}), { mode: 0o600 }).set({ token: 'hash' });
    assert.strictEqual(statSync(path).mode & 0o777, 0o600);
  });
});

describe('writeJsonFileQueued', () => {
  it('lands writes to one file in order, with the data as it was at each call', async () => {
    const path = `${dir}queued.json`;
    const data = { n: 1 };
    void writeJsonFileQueued(path, data);
    data.n = 2;
    void writeJsonFileQueued(path, data);
    data.n = 3;
    await flushJsonWrites();
    assert.deepStrictEqual(JSON.parse(readFileSync(path, 'utf-8')), { n: 2 });
  });
});

describe('jsonStore when a write fails', () => {
  it('keeps serving what is on disk, not what could not be saved', () => {
    const path = `${dir}blocked/store.json`;
    writeFileSync(`${dir}blocked`, 'a file where the folder should be');
    const store = jsonStore(path, () => ({ n: 1 }));
    assert.throws(() => store.set({ n: 2 }));
    assert.deepStrictEqual(store.get(), { n: 1 });
  });
});
