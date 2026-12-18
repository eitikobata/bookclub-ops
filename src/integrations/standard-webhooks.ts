import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Standard Webhooks (https://www.standardwebhooks.com) signatures: the sender signs
 * "<webhook-id>.<webhook-timestamp>.<raw body>" with HMAC-SHA256 and sends
 * `webhook-signature: v1,<base64>` (several space-separated signatures allowed during secret
 * rotation). The timestamp check stops an old captured request from being replayed.
 */
export const TOLERANCE_SECONDS = 5 * 60;

export class WebhookSignatureError extends Error {}

/** A "whsec_<base64>" secret is the base64 key; any other string is used as raw bytes. */
function keyFrom(secret: string) {
  return secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret);
}

export function signStandardWebhook(secret: string, id: string, timestamp: number, body: Buffer | string) {
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`), Buffer.from(body)]);
  return `v1,${createHmac('sha256', keyFrom(secret)).update(signed).digest('base64')}`;
}

export function verifyStandardWebhook(
  secret: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  body: Buffer,
  nowMs = Date.now(), // transport time, not the business clock
) {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) throw new WebhookSignatureError('missing webhook-id, webhook-timestamp or webhook-signature');

  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowMs / 1000 - ts) > TOLERANCE_SECONDS) {
    throw new WebhookSignatureError('timestamp outside the tolerance window');
  }

  const expected = Buffer.from(signStandardWebhook(secret, id, ts, body));
  const matches = signature
    .split(' ')
    .map((s) => Buffer.from(s.trim()))
    .some((given) => given.length === expected.length && timingSafeEqual(given, expected));
  if (!matches) throw new WebhookSignatureError('invalid signature');
}
