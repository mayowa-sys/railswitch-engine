// Nomba's payment_failed event: it finishes a charge we never got an answer for,
// and does nothing in every other case. Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { app } from '../../src/app.js';
import { serve } from '../support/serve.js';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';
import { accountReference, cardReference } from '../../src/rails/nomba-format.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { createCascadeCoordinator } from '../../src/rails/billing-handler-dependencies.js';
import type { ChargeResult } from '../../src/rails/nomba-client.js';

const server = await serve(app);

const queue = vi.hoisted(() => ({ add: vi.fn(async () => undefined), getJob: vi.fn(async () => undefined) }));
vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: queue }));
vi.mock('../../src/webhooks/emitter.js', () => ({ emitWebhooks: vi.fn(async () => undefined) }));

const run = Date.now().toString(36);
const [mer, cus, pln] = ['mer', 'cus', 'pln'].map((p) => `${p}_fail${run}`) as [string, string, string];
const declined: ChargeResult = {
  status: 'failed', reason: 'insufficient_funds', retryable: true, processedAt: '2026-12-24T10:00:00Z', attemptRef: 'att_1',
};
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'F', email: `f+${run}@fail.test`, company: 'F', password_hash: 'x' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@fail.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
});
beforeEach(() => {
  vi.restoreAllMocks();
  queue.add.mockClear();
  vi.mocked(emitWebhooks).mockReset().mockResolvedValue(undefined);
  vi.stubEnv('NOMBA_WEBHOOK_SECRET', '');
});
afterAll(() => pool.end());

/** A subscription due its first card retry, and what Nomba sends if that charge fails. */
async function setup() {
  const sub = `sub_fail${run}${n}`;
  const inv = `inv_fail${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state: 'retrying', retry_count: 1,
    policy: { maxRetries: 3, ussdEnabled: false, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  await db.insert(InvoicesTable).values({ id: inv, merchant_id: mer, subscription_id: sub, amount: '5000', due_date: new Date() });
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));

  const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard');
  const retry = () => createCascadeCoordinator(mer).processRetry({
    subscriptionId: sub, invoiceId: inv, amount: 5000, paymentMethodToken: 'tok_good', retryCount: 1,
  });
  /** Nomba's event for the charge we just sent, echoing its reference. */
  const failure = (transaction: object = {}) => ({
    event_type: 'payment_failed',
    requestId: `req_${sub}`,
    data: {
      merchant: { userId: 'u1', walletId: 'w1' },
      order: { orderReference: cardReference(inv, charge.mock.calls.at(-1)?.[0].merchantTxRef ?? 'unknown') },
      transaction: {
        transactionId: `txn_${sub}`, type: 'online_checkout', transactionAmount: 50,
        responseCode: '51', responseCodeMessage: 'Insufficient Funds', ...transaction,
      },
    },
  });
  const post = (event: object) => request(server).post('/webhooks/nomba').send(event);
  const row = async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]!;
  return { sub, inv, charge, retry, failure, post, row };
}
const failuresTold = () => vi.mocked(emitWebhooks).mock.calls.filter(([w]) => w.event === 'payment.failed').length;
const retriesQueued = () => queue.add.mock.calls.filter(([name]) => (name as unknown) === 'cascade_retry').length;

describe('payment_failed', () => {
  it('continues recovery when the charge got no answer', async () => {
    const t = await setup();
    t.charge.mockRejectedValueOnce(new Error('socket hang up'));
    await expect(t.retry()).rejects.toThrow('socket hang up');
    expect((await t.row()).state).toBe('charging');

    const event = t.failure();
    expect((await t.post(event)).body).toEqual({ status: 'ok' });
    expect(await t.row()).toMatchObject({ state: 'retrying', retry_count: 2, last_failure_reason: 'insufficient_funds' });
    expect([failuresTold(), retriesQueued()]).toEqual([1, 1]);

    expect((await t.post(event)).body).toEqual({ status: 'ok', deduplicated: true });
    expect([failuresTold(), retriesQueued()]).toEqual([1, 1]);
  });

  it('moves on to a transfer account when the card can never work', async () => {
    const t = await setup();
    const open = vi.spyOn(MockNombaClient.prototype, 'createVirtualAccount');
    t.charge.mockRejectedValueOnce(new Error('socket hang up'));
    await t.retry().catch(() => undefined);
    await t.post(t.failure({ responseCode: '54', responseCodeMessage: 'Expired Card' }));
    const row = await t.row();
    expect(row).toMatchObject({ state: 'va_fallback', last_failure_reason: 'card_expired' });
    expect(row.va_id).toBeTruthy();
    expect(open).toHaveBeenCalledTimes(1);
    expect(retriesQueued()).toBe(0);
  });

  it('adds nothing after the charge itself reported the decline', async () => {
    const t = await setup();
    t.charge.mockResolvedValueOnce(declined);
    await t.retry();
    expect((await t.post(t.failure())).status).toBe(200);
    expect(await t.row()).toMatchObject({ state: 'retrying', retry_count: 2 });
    expect([failuresTold(), retriesQueued()]).toEqual([1, 1]);
  });

  it('counts one decline once when the event beats the answer to the charge', async () => {
    const t = await setup();
    const email = vi.spyOn(RailOrchestrator.prototype, 'sendPaymentFailedEmail').mockResolvedValue(undefined);
    t.charge.mockImplementationOnce(async () => {
      expect((await t.post(t.failure())).status).toBe(200);
      return declined;
    });
    await t.retry();
    expect(await t.row()).toMatchObject({ state: 'retrying', retry_count: 2 });
    expect([failuresTold(), retriesQueued(), email.mock.calls.length]).toEqual([1, 1, 1]);
  });

  it("doesn't fail the charge in progress because of an earlier attempt", async () => {
    const t = await setup();
    t.charge.mockResolvedValueOnce(declined);
    await t.retry();
    const late = t.failure();
    await db.update(SubscriptionsTable).set({ state: 'charging' }).where(eq(SubscriptionsTable.id, t.sub));
    await t.post(late);
    await t.post({ ...t.failure(), requestId: `${late.requestId}_x`, data: { ...late.data, order: { orderReference: cardReference(t.inv, 'not ours') } } });
    expect(await t.row()).toMatchObject({ state: 'charging', retry_count: 2 });
  });

  it.each(['payment_failed', 'payment_success'])('changes nothing for a customer who has paid (%s)', async (event_type) => {
    const t = await setup();
    await t.retry();
    expect((await t.row()).state).toBe('active');
    vi.mocked(emitWebhooks).mockClear();
    const event = { ...t.failure({ status: 'FAILED' }), event_type };
    expect((await t.post(event)).status).toBe(200);
    expect(await t.row()).toMatchObject({ state: 'active', retry_count: 0 });
    expect([failuresTold(), retriesQueued()]).toEqual([0, 0]);
  });

  it('leaves the transfer account open when a transfer fails', async () => {
    const t = await setup();
    await db.update(SubscriptionsTable).set({ state: 'va_fallback' }).where(eq(SubscriptionsTable.id, t.sub));
    const event = t.failure({
      type: 'vact_transfer', aliasAccountReference: accountReference(t.inv),
      responseCode: '07', responseCodeMessage: 'VIRTUAL_ACCOUNT_EXPIRED',
    });
    expect((await t.post(event)).status).toBe(200);
    expect((await t.row()).state).toBe('va_fallback');
    expect(failuresTold()).toBe(0);
  });
});
