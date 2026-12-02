import assert from 'node:assert';
import { describe, it } from 'node:test';
import { asksToSavePassword, matchSaved, parsePasswordRequest } from '../../utils/password-request.js';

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
      "what's the password policy?",
      'fix the login password',
      'why did the pw tests fail',
      'the login page rejects a correct password since the release this morning on web-01',
    ]) {
      assert.strictEqual(kind(text), null, text);
    }
  });
});

describe('matchSaved', () => {
  const saved = ['Staging', 'Staging DB', 'VPN password', 'Demo server', 'GitLab token'].map((name) => ({ name }));
  const match = (text) => {
    const { found, rest, more } = matchSaved(text, saved);
    return { found: found.map((p) => p.name), rest, more };
  };
  const clean = (...found) => ({ found, rest: '', more: false });

  it('finds the one whose whole name was said, and nothing else was', () => {
    assert.deepStrictEqual(match('password for staging db'), clean('Staging DB'));
    assert.deepStrictEqual(match("what's the STAGING-DB password please"), clean('Staging DB'));
    assert.deepStrictEqual(match('was ist das Passwort für staging db'), clean('Staging DB'));
    assert.deepStrictEqual(match('qual é a senha do demo server'), clean('Demo server'));
    assert.deepStrictEqual(match('password for VPN password'), clean('VPN password'));
    assert.deepStrictEqual(match('password for gitlab token'), clean('GitLab token'));
  });

  it('prefers the longer name, and finds two that were both said', () => {
    assert.deepStrictEqual(match('staging password'), clean('Staging'));
    assert.deepStrictEqual(match('password for staging db and demo server'), clean('Staging DB', 'Demo server'));
  });

  it('never matches on part of a name', () => {
    assert.deepStrictEqual(match("what's the pw for my server").found, []);
    assert.deepStrictEqual(match('password for the db').found, []);
  });

  it('says what else was asked', () => {
    assert.strictEqual(match('password for staging db and the root ssh key').rest, 'root ssh key');
    assert.strictEqual(match('password for staging db and production').rest, 'production');
    assert.ok(match('staging db password and the root password').more);
  });
});
