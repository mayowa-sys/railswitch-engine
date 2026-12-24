/**
 * Idempotency key for one renewal: the subscription plus the billing date.
 *
 * The date is what separates "the same renewal asked for twice" (same key, so
 * charge once) from "next month's renewal" (new key, so charge again).
 */
export function renewalKey(subscriptionId: string, dueAt: Date): string {
  return `billing:${subscriptionId}:${dueAt.getTime()}`;
}

/**
 * Idempotency key for one card retry: the cycle's invoice plus the attempt number.
 * The scheduled retry, a payday promise and "retry now" all use it, so whichever
 * runs first makes the attempt and the others do nothing.
 */
export function retryKey(subscriptionId: string, invoiceId: string, retryCount: number): string {
  return `billing:${subscriptionId}:retry:${invoiceId}:${retryCount}`;
}
