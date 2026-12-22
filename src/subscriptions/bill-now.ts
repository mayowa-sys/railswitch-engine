// Billing a due renewal now, instead of waiting for the hourly poll.
//
// The poll (billing.worker.ts) enqueues a "charge" job for every active
// subscription whose next_billing_at has passed. This builds the same job for
// one subscription, with a job id tied to that billing date, so asking twice
// (or racing the poll's own run for this period) queues a single charge, and
// the charge job itself still checks the state before charging.

import { renewalKey } from './renewal-key.js';

export interface DueSubscription {
  id: string;
  customer_id: string;
  plan_id: string;
  merchant_id: string;
  state: string;
  next_billing_at: Date | null;
}

export type BillNowDecision =
  | {
      ok: true;
      jobId: string;
      data: { subscriptionId: string; customerId: string; planId: string; idemKey: string; merchantId: string };
    }
  | { ok: false; reason: 'not_active' | 'not_due' };

export function billNow(sub: DueSubscription, now: Date = new Date()): BillNowDecision {
  if (sub.state !== 'active') return { ok: false, reason: 'not_active' };
  if (!sub.next_billing_at || sub.next_billing_at.getTime() > now.getTime()) return { ok: false, reason: 'not_due' };
  return {
    ok: true,
    // BullMQ custom job ids may not contain ':'.
    jobId: `bill-now-${sub.id}-${sub.next_billing_at.getTime()}`,
    data: {
      subscriptionId: sub.id,
      customerId: sub.customer_id,
      planId: sub.plan_id,
      idemKey: renewalKey(sub.id, sub.next_billing_at),
      merchantId: sub.merchant_id,
    },
  };
}
