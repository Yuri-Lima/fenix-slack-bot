import assert from 'node:assert';
import { describe, it } from 'node:test';
import { bareNameRequest, matchSaved, mayHoldPassword, parsePasswordRequest } from '../../utils/password-request.js';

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
      'Bitte das Passwort hunter2 für staging speichern',
      "I'd like to save the staging password hunter2",
      'Quero salvar a senha hunter2',
      'kannst du das neue Passwort hinterlegen: hunter2',
      'please save the test password Geheim123!',
      'save the password for the test db: Geheim123!',
    ]) {
      assert.strictEqual(kind(text), 'save', text);
      assert.ok(mayHoldPassword(text) || !/hunter2/.test(text), text);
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
      'how do we store the password in the login code?',
      'where is the password saved?',
      'Users keep getting "invalid password" errors on staging, any idea?',
      'can you check if we store passwords in plain text anywhere in the codebase?',
      'explain what happens when we store the password in the DB',
      'Kannst du prüfen, wo wir Passwörter speichern?',
      'In welcher Tabelle werden Passwörter gespeichert?',
      'O que faz o método que guarda a senha?',
      'Create a YouTrack task: saving the password in the profile dialog fails',
      'why did the pw tests fail',
      'the login page rejects a correct password since the release this morning on web-01',
    ]) {
      assert.strictEqual(kind(text), null, text);
    }
  });
});

describe('mayHoldPassword', () => {
  it('is true when one may be typed in', () => {
    for (const text of [
      'new staging password: sommer',
      'das Passwort lautet sommer',
      'the pw is sommer',
      'senha é sommer',
      'use Tr0ub4dor as the password there',
      'neues Passwort Geheim!2026x fürs Staging',
      'please keep the password',
      'is it ok to save the staging password Geheim123! until Friday?',
      'staging pw Geheim123!',
      'The staging password is Geheim123!',
      'the pw hunter2 works',
      'Kennwort für Staging: Geheim123!',
    ]) {
      assert.ok(mayHoldPassword(text), text);
    }
  });

  it('is false when a message only talks about passwords', () => {
    for (const text of [
      'the password reset page is broken',
      'Der Kunde hat sein Passwort vergessen',
      'DEV-1234 users cannot change their password',
      'the build is red since r1234',
      'Login password label overlaps on iPhone 15 (iOS17)',
      'Build 5.2.1 failed: password-reset.spec.ts on web-01',
      'user-password.service.ts changed in a1b2c3d4e5f6',
      'The user could not save the password change, error 500',
      'Users keep getting "invalid password" errors on staging, any idea?',
      'can you check if we store passwords in plain text anywhere?',
      'the password is wrong since yesterday',
      'ask jane1@example.com about the password policy, DEV-1234',
    ]) {
      assert.ok(!mayHoldPassword(text), text);
    }
  });
});

describe('long text', () => {
  it('is checked quickly when its accents are out of order', () => {
    const text = `a${'\u0301'.repeat(100_000)}${'\u0316'.repeat(100_000)} password`;
    const started = performance.now();
    mayHoldPassword(text);
    assert.ok(performance.now() - started < 500);
  });

  for (const [name, unit] of Object.entries({
    words: 'password ',
    saves: 'save password ',
    plain: 'a b ',
    one: 'x',
    equals: 'pw a',
    colons: ': ',
  })) {
    it(`is checked quickly (${name})`, () => {
      const text = `password ${unit.repeat(200_000 / unit.length)}`;
      const started = performance.now();
      mayHoldPassword(text);
      parsePasswordRequest(text);
      bareNameRequest(text, [{ name: 'staging' }]);
      assert.ok(performance.now() - started < 500);
    });
  }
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
