// Translates between our values and Nomba's, in one place.
//
// We store money in kobo. Nomba's API and webhooks use naira:
// https://developer.nomba.com/docs/api-basics/definitions

import { createHash } from 'node:crypto';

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
