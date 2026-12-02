import assert from 'node:assert';
import { describe, it } from 'node:test';
import { asksToSavePassword, findByName, parsePasswordRequest } from '../../utils/password-request.js';

const kind = (text) => parsePasswordRequest(text)?.kind ?? null;

describe('parsePasswordRequest', () => {
  it('reads requests to save one, whatever else was typed in them', () => {
    for (const text of [
      'save a password',
      'Save password staging hunter2 for 2 days',
      'hey Fenix, can you please save this password: hunter2',
      'store the staging db password hunter2',
      'save it: password hunter2',
      'the staging password is hunter2, please save it',
      '<@U0BOT123> keep a password for me',
      'speichere das Passwort hunter2',
      'guarda a senha hunter2',
    ]) {
      assert.strictEqual(kind(text), 'save', text);
      assert.ok(asksToSavePassword(text), text);
    }
  });

  it('reads requests for the list', () => {
    for (const text of ['passwords', 'list passwords', 'show me all saved passwords', 'which passwords do you have?']) {
      assert.strictEqual(kind(text), 'list', text);
    }
  });

  it('reads requests for one', () => {
    for (const text of [
      'password for staging',
      "what's the staging password?",
      'can you give me the password of staging db',
      'staging password',
      'was ist das Passwort für staging?',
      'qual a senha do staging?',
    ]) {
      assert.strictEqual(kind(text), 'show', text);
    }
  });

  it('leaves messages that only talk about passwords', () => {
    for (const text of [
      'save this as feedback: the password answer was wrong',
      'create a ticket: users cannot change their password after the last release went out',
      'save the password reset test results',
      'which tests failed in the last build?',
      'the login page rejects a correct password since the release this morning on web-01',
    ]) {
      assert.strictEqual(kind(text), null, text);
    }
  });
});

describe('findByName', () => {
  const saved = [{ name: 'Staging DB' }, { name: 'Staging VPN password' }, { name: 'Wifi' }];
  const find = (text) => findByName(/** @type {any} */ (parsePasswordRequest(text)), saved).map((p) => p.name);

  it('finds the one whose whole name was said', () => {
    assert.deepStrictEqual(find('password for staging db'), ['Staging DB']);
    assert.deepStrictEqual(find("what's the WIFI password?"), ['Wifi']);
    assert.deepStrictEqual(find('staging vpn password'), ['Staging VPN password']);
  });

  it('offers those sharing a word when no whole name was said', () => {
    assert.deepStrictEqual(find('staging password'), ['Staging DB', 'Staging VPN password']);
  });

  it('needs the whole name in a long message', () => {
    assert.deepStrictEqual(
      find('show me every test on staging that checks whether the password is long enough for us'),
      [],
    );
  });

  it('finds nothing for another name', () => {
    assert.deepStrictEqual(find('password for production'), []);
  });
});
