import { createHmac } from 'node:crypto';
import { config } from '../config.js';
import { safeEqual } from '../utils/random-token.js';
import { nowSec } from '../utils/time.js';
import { createTokenReader } from '../utils/tokens.js';

// The one way Fenix checks and reads what GitLab's webhook sends (POST /webhooks/gitlab in mcp/server.js): the
// signature every delivery carries, and which pipeline it is about. A delivery only says that a pipeline changed;
// what happened is read from GitLab's API (utils/gitlab-notify.js), so a late, repeated or lost one does no harm.

/** The webhook's signing token (`whsec_…`), shown once by GitLab when the webhook is made. */
export const webhookToken = createTokenReader('GITLAB_WEBHOOK_TOKEN', '.gitlab_webhook_token');

/** How far a delivery's timestamp may be from now, so one that was recorded cannot be sent again later. */
const MAX_AGE_SEC = 5 * 60;
const TOKEN_PREFIX = 'whsec_';
/** Bytes of the key in a signing token; a shorter one is a token pasted wrong, and is refused. */
const KEY_BYTES = 32;

/**
 * Whether GitLab signed this delivery with the webhook's signing token (Standard Webhooks: HMAC-SHA256 over
 * `id.timestamp.body`).
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string} body - as received, before it is parsed
 * @param {string | null} token
 * @returns {boolean}
 */
export function isSigned(headers, body, token) {
  const id = String(headers['webhook-id'] ?? '');
  const timestamp = String(headers['webhook-timestamp'] ?? '');
  if (!token?.startsWith(TOKEN_PREFIX) || !id || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSec() - Number(timestamp)) > MAX_AGE_SEC) return false;
  const key = Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64');
  if (key.length < KEY_BYTES) return false;
  const expected = `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
  // Several signatures come separated by spaces while a token is being replaced
  return String(headers['webhook-signature'] ?? '')
    .split(' ')
    .some((signature) => safeEqual(signature, expected));
}

/**
 * The finished pipeline a delivery is about; null for anything Fenix does not act on (another project, another
 * event, a pipeline still running or canceled, one that only carries another CI's statuses).
 * @param {any} payload
 * @returns {number | null}
 */
export function finishedPipeline(payload) {
  const { object_kind: kind, object_attributes: pipeline, project } = payload ?? {};
  if (kind !== 'pipeline' || project?.path_with_namespace !== config.gitlab.project) return null;
  if (pipeline?.source === 'external' || !['failed', 'success'].includes(pipeline?.status)) return null;
  return Number.isSafeInteger(pipeline.id) ? pipeline.id : null;
}
