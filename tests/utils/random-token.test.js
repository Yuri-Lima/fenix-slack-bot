import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';

import { hashSecret, randomToken, safeEqual } from '../../utils/random-token.js';

describe('random-token', () => {
  it('makes URL-safe random strings of the requested strength', () => {
    assert.match(randomToken(12), /^[A-Za-z0-9_-]{16}$/);
    assert.notStrictEqual(randomToken(), randomToken());
  });

  it('hashes secrets as SHA-256 base64url, the PKCE S256 form', () => {
    assert.strictEqual(hashSecret('verifier'), createHash('sha256').update('verifier').digest('base64url'));
  });

  it('compares secrets in constant time, including different lengths', () => {
    assert.strictEqual(safeEqual('Bearer abc', 'Bearer abc'), true);
    assert.strictEqual(safeEqual('Bearer abc', 'Bearer abd'), false);
    assert.strictEqual(safeEqual('', 'Bearer abc'), false);
  });
});
