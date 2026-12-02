import assert from 'node:assert';
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, before, describe, it, mock } from 'node:test';
import { config, resolvePath } from '../../config.js';

process.env.FENIX_PASSWORD_KEY = 'k'.repeat(64);
// Its own folder: test files run in parallel, and another one saves passwords too
config.dataDir = `${config.dataDir}/password-store`;
const FILE = join(resolvePath(config.dataDir), 'passwords.json');
const NOW = new Date('2026-12-02T10:00:00Z');
const UNTIL = new Date('2026-12-03T10:00:00Z');
const LATER = new Date('2026-12-03T10:00:01Z');

describe('password store', () => {
  /** @type {typeof import('../../utils/password-store.js')} */
  let store;
  before(async () => {
    rmSync(FILE, { force: true });
    store = await import('../../utils/password-store.js');
  });
  afterEach(() => {
    for (const p of store.savedPasswords(new Date(0))) store.deletePassword(p.id);
  });
  const save = (name = 'Staging DB', password = 'hünter2 <&> `x`') =>
    store.savePassword({ name, password, savedBy: 'U0OWNER', until: UNTIL, now: NOW });

  it('gives back exactly what was saved', () => {
    assert.strictEqual(store.openPassword(save()), 'hünter2 <&> `x`');
  });

  it('writes it encrypted, in a file only its user can read', () => {
    save('Staging DB', 'hunter2-plain');
    const raw = readFileSync(FILE, 'utf-8');
    assert.ok(raw.includes('Staging DB'));
    assert.ok(!raw.includes('hunter2-plain'));
    assert.ok(!raw.includes(Buffer.from('hunter2-plain').toString('base64')));
    assert.strictEqual(statSync(FILE).mode & 0o777, 0o600);
  });

  it('never returns an expired one, even before it is deleted', () => {
    const { id } = save();
    assert.ok(store.findPassword(id, NOW));
    assert.strictEqual(store.findPassword(id, LATER), null);
    assert.deepStrictEqual(store.savedPasswords(LATER), []);
    assert.strictEqual(store.passwordNamed('staging db', LATER), undefined);
  });

  it('deletes expired ones from the file and keeps the rest', () => {
    save();
    store.savePassword({
      name: 'Wifi',
      password: 'x',
      savedBy: 'U0OWNER',
      until: new Date('2026-12-09T00:00:00Z'),
      now: NOW,
    });
    assert.deepStrictEqual(store.sweepPasswords(NOW), []);
    assert.deepStrictEqual(store.sweepPasswords(LATER), ['Staging DB']);
    const raw = readFileSync(FILE, 'utf-8');
    assert.ok(!raw.includes('Staging DB'));
    assert.ok(raw.includes('Wifi'));
  });

  it('cannot be read once its end was edited in the file', () => {
    const entry = save();
    assert.throws(() => store.openPassword({ ...entry, until: '2030-01-01T00:00:00.000Z' }));
    assert.throws(() => store.openPassword({ ...entry, id: 'other' }));
  });

  it('finds a name however it is written', () => {
    save('Staging-DB');
    assert.ok(store.passwordNamed('staging db', NOW));
    assert.ok(!store.passwordNamed('staging', NOW));
  });

  it('sweeps at start, so what expired while Fenix was stopped goes at once', () => {
    store.savePassword({
      name: 'Old',
      password: 'x',
      savedBy: 'U0OWNER',
      until: new Date(Date.now() - 1000),
      now: new Date(Date.now() - 5000),
    });
    const logger = { info: mock.fn(), error: mock.fn() };
    clearInterval(store.startPasswordSweep(logger));
    assert.match(logger.info.mock.calls[0].arguments[0], /Old/);
    assert.ok(existsSync(FILE) && !readFileSync(FILE, 'utf-8').includes('Old'));
  });
});

describe('password store without a key', () => {
  it('is off and refuses to save', async () => {
    const key = process.env.FENIX_PASSWORD_KEY;
    process.env.FENIX_PASSWORD_KEY = 'too short';
    try {
      const off = await import(`${new URL('../../utils/password-store.js', import.meta.url).href}?off`);
      assert.strictEqual(off.passwordsEnabled(), false);
      assert.throws(() => off.savePassword({ name: 'x', password: 'y', savedBy: 'U', until: UNTIL, now: NOW }));
    } finally {
      process.env.FENIX_PASSWORD_KEY = key;
    }
  });
});
