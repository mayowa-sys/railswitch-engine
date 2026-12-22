/**
 * Idempotency key for one renewal: the subscription plus the billing date.
 *
 * The date is what separates "the same renewal asked for twice" (same key, so
 * charge once) from "next month's renewal" (new key, so charge again).
 */
export function renewalKey(subscriptionId: string, dueAt: Date): string {
  return `billing:${subscriptionId}:${dueAt.getTime()}`;
}
