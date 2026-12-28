// The scheduled card retry, run the way BullMQ runs it. BullMQ can run a job
// again (for example when a deploy stops the worker mid-charge), so one attempt
// must reach the card once. Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { hashApiKey } from '../../src/middleware/api-key.js';
import { ApiKeysTable } from '../../src/schema/api_keys.schema.js';
import { AuditLog } from '../../src/schema/audit_log.schema.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';
import { serve } from '../support/serve.js';
import { cardReference } from '../../src/rails/nomba-format.js';
import { renewalKey } from '../../src/subscriptions/renewal-key.js';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { PaymentMethodsTable } from '../../src/schema/payment_methods.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import type { ChargeResult } from '../../src/rails/nomba-client.js';

type Job = { name: string; data: Record<string, unknown> };
const bull = vi.hoisted(() => {
  process.env.REDIS_URL ??= 'redis://unused'; // the worker only starts when this is set
  return { run: undefined as unknown as (job: unknown) => Promise<void>, queued: [] as { id?: string; name: string; data: object }[] };
});
vi.mock('bullmq', () => ({
  Worker: class { constructor(_name: string, run: typeof bull.run) { bull.run = run; } },
  Queue: class {
    // Like BullMQ, adding a job whose id already exists does nothing.
    async add(name: string, data: object, opts: { jobId?: string } = {}) {
      if (!opts.jobId || !bull.queued.some((j) => j.id === opts.jobId)) bull.queued.push({ id: opts.jobId, name, data });
    }
    async getJob() { return undefined; }
  },
}));
vi.mock('../../src/webhooks/emitter.js', () => ({ emitWebhooks: vi.fn(async () => undefined) }));
await import('../../src/workers/billing.worker.js');
const { app } = await import('../../src/app.js');
const server = await serve(app);

const run = Date.now().toString(36);
const [mer, cus, pln] = ['mer', 'cus', 'pln'].map((p) => `${p}_sched${run}`) as [string, string, string];
const declined: ChargeResult = {
  status: 'failed', reason: 'insufficient_funds', retryable: true, processedAt: '2026-12-24T10:00:00Z', attemptRef: 'att_1',
};
const key = `sk_test_${mer}__${randomBytes(16).toString('base64url')}`;
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'S', email: `s+${run}@sched.test`, company: 'S', password_hash: 'x' });
  await db.insert(ApiKeysTable).values({ merchant_id: mer, key_hash: hashApiKey(key), key_prefix: key.slice(0, 22), type: 'test' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@sched.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
  await db.insert(PaymentMethodsTable).values({
    customer_id: cus, merchant_id: mer, type: 'card', nomba_token: 'tok_good',
    last4: '4242', brand: 'visa', exp_month: '12', exp_year: '2030', is_default: true,
  });
});
beforeEach(() => {
  vi.restoreAllMocks();
  bull.queued.length = 0;
  vi.mocked(emitWebhooks).mockReset().mockResolvedValue(undefined);
  vi.stubEnv('NOMBA_WEBHOOK_SECRET', '');
});
afterAll(() => pool.end());

/** A subscription waiting for its first card retry, and the job that will run it. */
async function setup() {
  const sub = `sub_sched${run}${n}`;
  const inv = `inv_sched${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state: 'retrying', retry_count: 1,
    policy: { maxRetries: 3, ussdEnabled: false, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  await db.insert(InvoicesTable).values({ id: inv, merchant_id: mer, subscription_id: sub, amount: '5000', due_date: new Date() });
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));
  const job: Job = { name: 'cascade_retry', data: { subscriptionId: sub, invoiceId: inv, amount: 5000, merchantId: mer, retryCount: 1 } };
  const row = async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]!;
  const nextJob = () => bull.queued.filter((j) => j.name === 'cascade_retry').at(-1);
  const invoices = () => db.select().from(InvoicesTable).where(eq(InvoicesTable.subscription_id, sub));
  return { sub, inv, job, row, nextJob, invoices };
}

describe('a scheduled card retry', () => {
  it('charges once when the job runs again while its charge is still in flight', async () => {
    let answer!: (r: ChargeResult) => void;
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard')
      .mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { job, row } = await setup();

    const first = bull.run(job);
    await vi.waitFor(() => expect(charge).toHaveBeenCalledTimes(1));
    const again = bull.run(job);
    await Promise.race([again, vi.waitFor(() => expect(charge).toHaveBeenCalledTimes(2))]);
    expect(charge).toHaveBeenCalledTimes(1);

    answer({ status: 'succeeded', chargeId: 'chg_1', amount: 5000, currency: 'NGN', processedAt: '2026-12-24T10:00:00Z' });
    await Promise.all([first, again]);
    expect((await row()).state).toBe('active');
  });

  it("doesn't bring the next attempt forward when an old job runs again", async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockResolvedValue(declined);
    const { job, row, nextJob } = await setup();
    await bull.run(job);
    expect(await row()).toMatchObject({ state: 'retrying', retry_count: 2 });

    await bull.run(job);
    expect(charge).toHaveBeenCalledTimes(1);

    // The next attempt is a new charge, with its own reference.
    await bull.run(nextJob());
    expect(charge).toHaveBeenCalledTimes(2);
    expect(new Set(charge.mock.calls.map(([c]) => c.merchantTxRef)).size).toBe(2);
  });

  it('queues the next attempt if the worker stopped before doing so', async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockResolvedValue(declined);
    const { job, nextJob } = await setup();
    await bull.run(job);
    const next = nextJob();
    bull.queued.length = 0; // it never got as far as the queue

    await bull.run(job);
    expect(nextJob()).toEqual(next);
    await bull.run(job);
    expect(bull.queued).toHaveLength(1);
    expect(charge).toHaveBeenCalledTimes(1);
  });

  it('leaves a payday promise in place when an old job runs again', async () => {
    vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockResolvedValue(declined);
    const { sub, inv, job } = await setup();
    await bull.run(job);
    bull.queued.length = 0; // the promise replaced the scheduled retry
    await db.update(SubscriptionsTable)
      .set({ metadata: { promise_to_pay: { date: '2027-01-25', invoice_id: inv, job_id: `promise-${sub}-${inv}`, created_at: '' } } })
      .where(eq(SubscriptionsTable.id, sub));
    await bull.run(job);
    expect(bull.queued).toEqual([]);
  });

  it('still charges on the promised day when another retry was declined first', async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockResolvedValueOnce(declined);
    const { job, row } = await setup();
    const promise: Job = { ...job, data: { ...job.data, retryCount: undefined } };
    await bull.run(job);
    await bull.run(promise);
    expect(charge).toHaveBeenCalledTimes(2);
    expect((await row()).state).toBe('active');
  });
});

describe('a card payment confirmed by both the charge and the webhook', () => {
  /** Nomba's payment_success for a charge, sent before or after the charge answers. */
  const confirm = (inv: string, merchantTxRef: string) =>
    request(server).post('/webhooks/nomba').send({
      event_type: 'payment_success',
      requestId: `req_${inv}`,
      data: {
        order: { orderReference: cardReference(inv, merchantTxRef) },
        transaction: { type: 'online_checkout', transactionAmount: 50 },
      },
    });

  it.each([
    ['retry', 'before'], ['retry', 'after'], ['renewal', 'before'], ['renewal', 'after'],
  ] as const)('is counted once (%s, webhook %s the answer)', async (kind, order) => {
    const { sub, job, row, invoices } = await setup();
    let toRun = job;
    if (kind === 'renewal') {
      const dueAt = new Date(Date.now() - 3_600_000);
      await db.update(SubscriptionsTable).set({ state: 'active', retry_count: 0, next_billing_at: dueAt }).where(eq(SubscriptionsTable.id, sub));
      toRun = { name: 'charge', data: { subscriptionId: sub, customerId: cus, planId: pln, merchantId: mer, idemKey: renewalKey(sub, dueAt) } };
    }
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockImplementation(async (c) => {
      if (order === 'before') expect((await confirm(c.invoiceId, c.merchantTxRef)).status).toBe(200);
      return { status: 'succeeded', chargeId: 'chg_1', amount: 5000, currency: 'NGN', processedAt: '2026-12-24T10:00:00Z' };
    });
    await bull.run(toRun);
    const { invoiceId, merchantTxRef } = charge.mock.calls[0]![0];
    const invoice = async () => (await invoices()).find((i) => i.id === invoiceId);
    expect(await invoice()).toMatchObject({ status: 'paid', amount_paid: '5000.00' }); // before any late webhook
    if (order === 'after') expect((await confirm(invoiceId, merchantTxRef)).status).toBe(200);

    expect(charge).toHaveBeenCalledTimes(1);
    expect(await invoice()).toMatchObject({ status: 'paid', amount_paid: '5000.00' });
    expect((await row()).state).toBe('active');
    expect(vi.mocked(emitWebhooks).mock.calls.map(([w]) => w.event)).toEqual(['charge.succeeded']);
  });
});

describe('a charge that never got an answer', () => {
  const poll = () => bull.run({ name: 'poll_subscriptions', data: {} });
  const told = (sub: string) =>
    vi.mocked(emitWebhooks).mock.calls.map(([w]) => w).filter((w) => w.data.subscription_id === sub);
  /** The charge started this long ago, and the worker heard nothing back. */
  async function lostCharge(minutesAgo: number) {
    const t = await setup();
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockRejectedValue(new Error('socket hang up'));
    await expect(bull.run(t.job)).rejects.toThrow('socket hang up');
    expect((await t.row()).state).toBe('charging');
    // Replace the audit row rather than edit it: audit rows can't be changed by design.
    await db.delete(AuditLog).where(eq(AuditLog.subscription_id, t.sub));
    await db.insert(AuditLog).values({
      merchant_id: mer, subscription_id: t.sub, from_state: 'retrying', to_state: 'charging', actor: 'system',
      reason: 'RETRY_DUE', timestamp: new Date(Date.now() - minutesAgo * 60_000),
    });
    return { ...t, charge };
  }

  it('is reported to the merchant once, and never charged again by itself', async () => {
    const { sub, inv, row, charge } = await lostCharge(61);
    await poll();
    await poll();
    expect(told(sub)).toEqual([
      { event: 'charge.unconfirmed', merchant_id: mer, data: expect.objectContaining({ subscription_id: sub, invoice_id: inv, amount_due: 5000 }) },
    ]);
    expect(charge).toHaveBeenCalledTimes(1);
    expect((await row()).state).toBe('charging');
  });

  it("isn't reported while Nomba may still send the answer", async () => {
    const { sub } = await lostCharge(45);
    await poll();
    expect(told(sub)).toEqual([]);
  });

  it('can be settled by a person who has checked with Nomba', async () => {
    const { sub, row, invoices } = await lostCharge(61);
    const res = await request(server).post(`/v1/actions/${sub}/mark-recovered`).set('Authorization', `Bearer ${key}`).send({ reason: 'seen in Nomba' });
    expect(res.status).toBe(200);
    expect((await row()).state).toBe('active');
    expect((await invoices())[0]!.status).toBe('paid');
  });
});
