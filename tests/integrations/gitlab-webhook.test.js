import assert from 'node:assert';
import { createHmac, randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import { finishedPipeline, isSigned } from '../../integrations/gitlab-webhook.js';
import { nowSec } from '../../utils/time.js';

const key = randomBytes(32);
const token = `whsec_${key.toString('base64')}`;

/** Headers GitLab would send for a body. */
const signed = (body, { timestamp = nowSec(), id = 'msg-1', by = key } = {}) => ({
  'webhook-id': id,
  'webhook-timestamp': String(timestamp),
  'webhook-signature': `v1,${createHmac('sha256', by).update(`${id}.${timestamp}.${body}`).digest('base64')}`,
});

describe('isSigned', () => {
  it('accepts what GitLab signed with the token, also among several signatures', () => {
    const headers = signed('{"a":"ü"}');
    assert.ok(isSigned(headers, '{"a":"ü"}', token));
    assert.ok(
      isSigned({ ...headers, 'webhook-signature': `v1,old ${headers['webhook-signature']}` }, '{"a":"ü"}', token),
    );
  });

  it('refuses another body, key, ID or an old delivery', () => {
    const headers = signed('{}');
    assert.ok(!isSigned(headers, '{ }', token));
    assert.ok(!isSigned(signed('{}', { by: randomBytes(32) }), '{}', token));
    assert.ok(!isSigned({ ...headers, 'webhook-id': 'msg-2' }, '{}', token));
    assert.ok(!isSigned(signed('{}', { timestamp: nowSec() - 600 }), '{}', token));
    assert.ok(!isSigned(signed('{}', { timestamp: nowSec() + 600 }), '{}', token));
  });

  it('refuses everything without a usable token or signature', () => {
    assert.ok(!isSigned({}, '{}', token));
    assert.ok(!isSigned(signed('{}'), '{}', null));
    // A token pasted wrong must never leave an empty or short key anyone could sign with
    for (const bad of ['whsec_', 'whsec_YQ==', key.toString('base64')]) {
      const short = Buffer.from(bad.replace('whsec_', ''), 'base64');
      assert.ok(!isSigned(signed('{}', { by: short }), '{}', bad), bad);
    }
  });
});

describe('finishedPipeline', () => {
  const event = (attributes, rest = {}) => ({
    object_kind: 'pipeline',
    object_attributes: { id: 7, status: 'failed', source: 'push', ...attributes },
    project: { path_with_namespace: 'acme/platform' },
    ...rest,
  });

  it('names a pipeline that failed or passed', () => {
    assert.strictEqual(finishedPipeline(event({})), 7);
    assert.strictEqual(finishedPipeline(event({ status: 'success' })), 7);
  });

  it('is null for anything else', () => {
    for (const other of [
      event({ status: 'running' }),
      event({ status: 'canceled' }),
      event({ source: 'external' }),
      event({ id: '7/../8' }),
      event({}, { project: { path_with_namespace: 'other/project' } }),
      event({}, { object_kind: 'merge_request' }),
      null,
      [],
    ]) {
      assert.strictEqual(finishedPipeline(other), null);
    }
  });
});
