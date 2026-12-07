import assert from 'node:assert';
import { describe, it } from 'node:test';
import { textResult } from '../../utils/helpers.js';
import { maskSecrets, maskTokens } from '../../utils/mask-secrets.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abc-DEF_123';

describe('maskSecrets', () => {
  it('masks key/value secrets, bearer tokens and URL passwords', () => {
    assert.strictEqual(
      maskSecrets('password=hunter2 Authorization: Bearer abc.def https://bob:pw@db.example/x'),
      'password=[redacted] Authorization: Bearer [redacted] https://bob:[redacted]@db.example/x',
    );
  });

  for (const [text, secret] of [
    ['DB_PASSWORD=s3cret!x', 's3cret'],
    ['AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI', 'wJalr'],
    ['client_secret=abc123', 'abc123'],
    ['Passwort: geheim1', 'geheim1'],
    ['senha: segredo', 'segredo'],
    ['pw: abc', 'abc'],
    ['use glpat-abcdefghij1234567890 here', 'abcdefghij'],
    ['xoxb-123456789012-abcdefgh', 'abcdefgh'],
    [`jwt ${JWT}`, 'eyJ'],
    ['redis://:pw9@cache:6379', 'pw9'],
    ['PASSWORD="a b"', 'a b'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNl'],
    ['{"password":"a, b"}', 'a, b'],
    ['{\\"password\\":\\"abc9\\"}', 'abc9'],
    ["'apiKey' => 'zz99'", 'zz99'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----', 'MIIabc'],
    ['<password>Geheim123!</password>', 'Geheim'],
    ['<add key="Password" value="Geheim1"/>', 'Geheim1'],
    ['Kennwort: geheim', 'geheim'],
    ['passcode=1234', '1234'],
    ['mysql --password Geheim1 -h db', 'Geheim1'],
    ['curl -u bob:Geheim1 https://x', 'Geheim1'],
    ['api key: abc', 'abc'],
    ['AccountKey=abc==;x', 'abc'],
    ['https://hooks.slack.com/services/T000/B000/XXXX', 'XXXX'],
    ['password=ab,cd12ef', 'cd12ef'],
    ['password="ab\\"cdEf"', 'cdEf'],
    ['password: |\n  geheim', 'geheim'],
    ['-----BEGIN PRIVATE KEY-----\nMIIabc (cut)', 'MIIabc'],
  ]) {
    it(`masks ${JSON.stringify(text.slice(0, 40))}`, () => {
      const masked = maskSecrets(text);
      assert.ok(!masked.includes(secret), masked);
      assert.ok(masked.includes('[redacted]'), masked);
    });
  }

  it('keeps JSON readable, and text that only names a secret', () => {
    assert.strictEqual(maskSecrets('{"password":"x9","user":"bob"}'), '{"password":"[redacted]","user":"bob"}');
    for (const text of ['the password reset page is broken', 'tokens: 1200', 'max_tokens=800', 'https://a.example/b']) {
      assert.strictEqual(maskSecrets(text), text);
    }
  });
});

describe('maskTokens', () => {
  it('leaves source code readable', () => {
    for (const code of [
      'const token = createTokenReader("FENIX_MCP_TOKEN", file);',
      'password: string;',
      'password: "Password"',
      `DB_PASSWORD=${'$'}{DB_PASSWORD}`,
      `url = \`postgres://app:${'$'}{process.env.DB_PW}@db\``,
      "label: { password: 'Enter your password' }",
      'if (token === expected) return secret;',
    ]) {
      assert.strictEqual(maskTokens(code), code);
    }
  });

  it('masks literals and tokens in it', () => {
    assert.strictEqual(maskTokens("password: 'hunter2'"), "password: '[redacted]'");
    assert.strictEqual(maskTokens('POSTGRES_PASSWORD=hunter2'), 'POSTGRES_PASSWORD=[redacted]');
    assert.ok(!maskTokens(`curl -H "Authorization: Bearer ${JWT}"`).includes('eyJ'));
  });

  for (const [text, secret] of [
    ['DB_PASSWORD=pa$$w0rd99', 'w0rd99'],
    ['DB_PASSWORD=$ecret12345', 'ecret'],
    ['password = "$uperS3cret!"', 'uperS3'],
    ['DB_PASSWORD="letmeinplease"', 'letmein'],
    ['password: "correct-horse-battery-staple"', 'horse'],
    ['Passwort: Geheim123!', 'Geheim'],
    ['DB_PASSWORD=Secr$et99', 'et99'],
  ]) {
    it(`masks ${text}`, () => assert.ok(!maskTokens(text).includes(secret), maskTokens(text)));
  }

  it('leaves what is no secret', () => {
    for (const text of [
      "token: 'app.config.v2'",
      'Secret = "s1"',
      "password: 'Mind. 8 Zeichen'",
      '.sk-spinner-double-bounce-child',
      'MAX_TOKEN=4096',
      'perm:admin.read.write',
      'password == "a1b2"',
    ]) {
      assert.strictEqual(maskTokens(text), text);
    }
  });

  it('is applied to every tool result', () => {
    assert.strictEqual(textResult('found glpat-abcdefghij1234567890').content[0].text, 'found [redacted]');
  });
});

describe('masking long text', () => {
  const n = 200_000;
  for (const [name, text] of Object.entries({
    dots: 'a.'.repeat(n / 2),
    schemes: 'a://'.repeat(n / 4),
    urlUsers: 'a://b:c'.repeat(n / 7),
    words: 'password'.repeat(n / 8),
    assigned: 'password='.repeat(n / 9),
    quotes: 'password="'.repeat(n / 10),
    spaces: `password${' '.repeat(n)}x`,
    bearers: 'Bearer '.repeat(n / 7),
    jwt: 'eyJaaaaaaaa.'.repeat(n / 12),
    dashes: 'eyJ-'.repeat(n / 4),
    keys: '-----BEGIN PRIVATE KEY-----'.repeat(n / 27),
    capitals: 'A_'.repeat(n / 2),
    perm: 'perm:aaaa.'.repeat(n / 10),
    letters: 'a'.repeat(n),
    commas: `password=${'a,'.repeat(n / 2)}`,
    xml: '<password '.repeat(n / 10),
    options: '--password '.repeat(n / 11),
    users: '-u a:'.repeat(n / 5),
    signed: 'password:a1'.repeat(n / 11),
    yaml: 'password: |\n '.repeat(n / 13),
    escapes: `password="${'\\\\'.repeat(n / 2)}`,
    backslashes: '\\\\"password'.repeat(n / 11),
  })) {
    it(`stays fast (${name})`, () => {
      const started = performance.now();
      maskSecrets(text);
      const ms = performance.now() - started;
      assert.ok(ms < 1500, `${Math.round(ms)} ms`);
    });
  }
});
