// Verifies that a webhook came from Nomba.
//
// Nomba signs selected fields plus the delivery timestamp, not the raw body:
// https://developer.nomba.com/docs/api-basics/webhook
// Note the amount and our own reference are not among the signed fields.

import { createHmac, timingSafeEqual } from 'node:crypto';

type Fields = Record<string, unknown>;

const asFields = (value: unknown): Fields => (value && typeof value === 'object' ? (value as Fields) : {});
const text = (value: unknown): string => (value === null || value === undefined ? '' : String(value));

function matches(expected: string, actual: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function nombaSignature(body: unknown, timestamp: string, secret: string): string {
  const event = asFields(body);
  const data = asFields(event.data);
  const merchant = asFields(data.merchant);
  const transaction = asFields(data.transaction);
  const responseCode = text(transaction.responseCode);
  const signed = [
    event.event_type,
    event.requestId,
    merchant.userId,
    merchant.walletId,
    transaction.transactionId,
    transaction.type,
    transaction.time,
    responseCode === 'null' ? '' : responseCode,
    timestamp,
  ].map(text).join(':');
  return createHmac('sha256', secret).update(signed).digest('base64');
}

export function verifyNombaSignature(
  body: unknown,
  signature: string | undefined,
  timestamp: string | undefined,
  secret: string,
): boolean {
  if (!signature) return false;
  if (timestamp && matches(nombaSignature(body, timestamp, secret), signature)) return true;
  // Payday's transfer simulator signs the whole JSON body, in hex, with the same secret.
  return matches(createHmac('sha256', secret).update(JSON.stringify(body) ?? '').digest('hex'), signature);
}
