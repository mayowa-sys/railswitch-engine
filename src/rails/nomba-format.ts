// Translates between our values and Nomba's, in one place.
//
// We store money in kobo. Nomba's API and webhooks use naira:
// https://developer.nomba.com/docs/api-basics/definitions

import { createHash } from 'node:crypto';
import type { ChargeFailureReason } from './nomba-client.js';

export const koboToNaira = (kobo: number): number => Math.round(kobo) / 100;
export const nairaToKobo = (naira: number): number => Math.round(naira * 100);

// Nomba echoes our reference back when the money arrives, so each one carries
// the invoice it pays. Invoice IDs never contain a dot.

/** Unique per charge attempt; the same attempt always gets the same reference. */
export function cardReference(invoiceId: string, idempotencyKey: string): string {
  return `${invoiceId}.${createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 16)}`;
}

const ACCOUNT_PREFIX = 'railswitch_';

/** Nomba needs at least 16 characters here; an invoice ID has 14. */
export const accountReference = (invoiceId: string): string => `${ACCOUNT_PREFIX}${invoiceId}`;

/** The invoice a reference belongs to. A bare invoice ID is returned as it is. */
export function invoiceIdFrom(reference: string): string {
  const ref = reference.trim();
  return (ref.startsWith(ACCOUNT_PREFIX) ? ref.slice(ACCOUNT_PREFIX.length) : ref).split('.')[0] ?? '';
}

/** Card network response codes, for replies that give only the number. */
const RESPONSE_CODES: Record<string, string> = {
  '51': 'insufficient funds',
  '54': 'expired card',
  '61': 'limit exceeded',
  '91': 'bank unavailable',
};

const RETRYABLE = ['insufficient', 'network', 'timeout', 'limit', 'processing', 'unavailable'];

/** Why a card was declined, and whether trying it again later could work. */
export function describeDecline(code: unknown, message: unknown): { reason: ChargeFailureReason; retryable: boolean } {
  const given = String(code ?? '');
  const worded = /[a-z]/i.test(given) ? given : String(message || given);
  const text = (RESPONSE_CODES[given] ?? worded).toLowerCase();
  const has = (...words: string[]) => words.some((word) => text.includes(word));

  let reason: ChargeFailureReason = 'unknown';
  if (has('insufficient')) reason = 'insufficient_funds';
  else if (has('expired', 'invalid_card')) reason = 'card_expired';
  else if (has('decline', 'do_not_honor')) reason = 'card_declined';
  else if (has('network', 'timeout')) reason = 'network_error';
  else if (has('bank', 'issuer')) reason = 'bank_unavailable';
  else if (has('limit', 'exceed')) reason = 'limit_exceeded';
  return { reason, retryable: has(...RETRYABLE) };
}
