import { describe, expect, it } from 'vitest';
import { billNow } from '../../src/subscriptions/bill-now.js';

const now = new Date('2026-12-09T15:00:00Z');
const sub = {
  id: 'sub_1',
  customer_id: 'cus_1',
  plan_id: 'plan_1',
  merchant_id: 'mer_1',
  state: 'active',
  next_billing_at: new Date('2026-12-09T14:00:00Z'),
};

describe('billNow', () => {
  it('builds the same charge job the poll would, keyed to the billing date', () => {
    const d = billNow(sub, now);
    expect(d).toEqual({
      ok: true,
      jobId: `bill-now-sub_1-${sub.next_billing_at.getTime()}`,
      data: { subscriptionId: 'sub_1', customerId: 'cus_1', planId: 'plan_1', idemKey: `billing:sub_1:${sub.next_billing_at.getTime()}`, merchantId: 'mer_1' },
    });
    expect(d.ok && d.jobId.includes(':')).toBe(false);
  });

  it('gives the same job id when asked twice for the same period', () => {
    const a = billNow(sub, now);
    const b = billNow(sub, new Date('2026-12-09T15:05:00Z'));
    expect(a.ok && b.ok && a.jobId === b.jobId).toBe(true);
  });

  it('gives the next period a different key, so it is charged again', () => {
    const a = billNow(sub, now);
    const next = new Date('2027-01-09T14:00:00Z');
    const b = billNow({ ...sub, next_billing_at: next }, next);
    expect(a.ok && b.ok && a.data.idemKey !== b.data.idemKey).toBe(true);
  });

  it('refuses a renewal that is not due yet or a subscription that is not active', () => {
    expect(billNow({ ...sub, next_billing_at: new Date('2026-12-10T00:00:00Z') }, now)).toEqual({ ok: false, reason: 'not_due' });
    expect(billNow({ ...sub, next_billing_at: null }, now)).toEqual({ ok: false, reason: 'not_due' });
    expect(billNow({ ...sub, state: 'retrying' }, now)).toEqual({ ok: false, reason: 'not_active' });
  });
});
