import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_SECONDS = 5 * 60;

export interface SignedRequest {
  messageId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
  body: Buffer;
}

/**
 * Recall.ai signs `id.timestamp.body` with HMAC-SHA256 and may send several signatures while a
 * secret is being rotated. Returns the message ID when one matches and the request is recent.
 */
export function verifySignature(request: SignedRequest, secrets: string[], now: Date): string | undefined {
  const { messageId, timestamp, signature, body } = request;
  if (!messageId || !timestamp || !signature || !/^\d+$/.test(timestamp)) return undefined;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return undefined;
  const received = signature
    .split(' ')
    .map((entry) => entry.split(','))
    .filter(([version, value]) => version === 'v1' && value !== undefined)
    .map(([, value]) => Buffer.from(value as string, 'base64'));
  const isValid = secrets.some((secret) => {
    const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
    const expected = createHmac('sha256', key).update(`${messageId}.${timestamp}.`).update(body).digest();
    return received.some((candidate) => candidate.length === expected.length && timingSafeEqual(candidate, expected));
  });
  return isValid ? messageId : undefined;
}
