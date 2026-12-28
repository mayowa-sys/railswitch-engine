// A cycle that is part paid waits for a person: nothing charges the card or
// chases the customer for the full amount. Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { app } from '../../src/app.js';
import { serve } from '../support/serve.js';
import { db, pool } from '../../src/db/client.js';
import { hashApiKey } from '../../src/middleware/api-key.js';
import { ApiKeysTable } from '../../src/schema/api_keys.schema.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { PaymentMethodsTable } from '../../src/schema/payment_methods.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { createBillingHandler, createCascadeCoordinator } from '../../src/rails/billing-handler-dependencies.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';
import { BillingHelper, BillingService } from '../../src/workers/billing.worker.js';
import { renewalKey } from '../../src/subscriptions/renewal-key.js';
import { GlobalLogger } from '../../src/utils/logger.js';

const server = await serve(app);

const queue = vi.hoisted(() => ({ add: vi.fn(async () => undefined), getJob: vi.fn(async () => undefined) }));
vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: queue }));
vi.mock('bullmq', () => ({ Worker: class {}, Queue: class { add() {} } })); // no worker
vi.mock('../../src/webhooks/emitter.js', () => ({ emitWebhooks: vi.fn(async () => undefined) }));

const run = Date.now().toString(36);
const [mer, cus, pln] = ['mer', 'cus', 'pln'].map((p) => `${p}_part${run}`) as [string, string, string];
const key = `sk_test_${mer}__${randomBytes(16).toString('base64url')}`;
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'P', email: `p+${run}@part.test`, company: 'P', password_hash: 'x' });
  await db.insert(ApiKeysTable).values({ merchant_id: mer, key_hash: hashApiKey(key), key_prefix: key.slice(0, 22), type: 'test' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@part.test', name: 'Ada' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
  await db.insert(PaymentMethodsTable).values({
    customer_id: cus, merchant_id: mer, type: 'card', nomba_token: 'tok_good',
    last4: '4242', brand: 'visa', exp_month: '12', exp_year: '2030', is_default: true,
  });
});
beforeEach(() => {
  vi.restoreAllMocks();
  queue.add.mockClear();
  vi.mocked(emitWebhooks).mockReset().mockResolvedValue(undefined);
});
afterAll(() => pool.end());

type State = 'retrying' | 'va_fallback' | 'ussd_fallback' | 'whatsapp_fallback';
async function setup(state: State, amountPaid = '3000') {
  const sub = `sub_part${run}${n}`;
  const inv = `inv_part${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state, retry_count: 1,
    policy: { maxRetries: 3, ussdEnabled: false, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  await db.insert(InvoicesTable).values({
    id: inv, merchant_id: mer, subscription_id: sub, amount: '5000', amount_paid: amountPaid, due_date: new Date(),
  });
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));
  const state_ = async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]!.state;
  return { sub, inv, state: state_ };
}
const call = (method: 'get' | 'post', path: string, body?: object) =>
  request(server)[method](path).set('Authorization', `Bearer ${key}`).send(body);

describe('a part-paid cycle', () => {
  it('is not charged to the card, by request or on schedule', async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard');
    const { sub, inv, state } = await setup('retrying');
    const res = await call('post', `/v1/recovery/${sub}/retry-now`);
    expect([res.status, res.body.error?.code]).toEqual([409, 'PAYMENT_UNDER_REVIEW']);
    await createCascadeCoordinator(mer).processRetry({
      subscriptionId: sub, invoiceId: inv, amount: 5000, paymentMethodToken: 'tok_good', retryCount: 1,
    });
    expect(charge).not.toHaveBeenCalled();
    expect(await state()).toBe('retrying');
  });

  it('is not reported as declined when the money arrives just before the charge', async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard');
    const { sub, inv } = await setup('retrying', '0');
    // The queue is asked after the request has checked the invoice, and before the charge.
    queue.getJob.mockImplementationOnce(async () => {
      await db.update(InvoicesTable).set({ amount_paid: '3000' }).where(eq(InvoicesTable.id, inv));
      return undefined;
    });
    const res = await call('post', `/v1/recovery/${sub}/retry-now`);
    expect([res.status, res.body.error?.code]).toEqual([409, 'NOT_CHARGED']);
    expect(charge).not.toHaveBeenCalled();
  });

  it('is still charged when nothing has arrived (control)', async () => {
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard');
    const { sub, state } = await setup('retrying', '0');
    expect((await call('post', `/v1/recovery/${sub}/retry-now`)).body.outcome).toBe('paid');
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await state()).toBe('active');
  });

  it('is not chased for the full amount when the account or the grace period expires', async () => {
    const message = vi.spyOn(RailOrchestrator.prototype, 'sendWhatsAppRecovery').mockResolvedValue(undefined);
    const reminder = vi.spyOn(RailOrchestrator.prototype, 'sendDunningReminder').mockResolvedValue(undefined);
    const va = await setup('va_fallback');
    await createCascadeCoordinator(mer).handleVAExpiry(va.sub, va.inv, mer);
    const wa = await setup('whatsapp_fallback');
    await createCascadeCoordinator(mer).handleGraceExpiry(wa.sub, mer);
    expect([await va.state(), await wa.state()]).toEqual(['va_fallback', 'whatsapp_fallback']);
    expect(message).not.toHaveBeenCalled();
    expect(reminder).not.toHaveBeenCalled();
  });

  // Part of the money arrives while the card is being charged, and the card then declines.
  describe.each([
    ['another try could work', 'insufficient_funds', true],
    ['the card can never work', 'card_expired', false],
  ] as const)('that arrives during a charge, when %s', (_name, reason, retryable) => {
    const declineAfterPartPayment = () =>
      vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockImplementation(async ({ invoiceId }) => {
        await db.update(InvoicesTable).set({ amount_paid: '3000' }).where(eq(InvoicesTable.id, invoiceId));
        return { status: 'failed', reason, retryable, processedAt: '2026-12-24T10:00:00Z' };
      });
    const chased = () => ({
      events: vi.mocked(emitWebhooks).mock.calls.map(([w]) => w.event),
      jobs: queue.add.mock.calls.length,
    });

    it('is not chased after a retry', async () => {
      const charge = declineAfterPartPayment();
      const email = vi.spyOn(RailOrchestrator.prototype, 'sendPaymentFailedEmail').mockResolvedValue(undefined);
      const open = vi.spyOn(MockNombaClient.prototype, 'createVirtualAccount');
      const { sub, inv } = await setup('retrying', '0');
      await createCascadeCoordinator(mer).processRetry({
        subscriptionId: sub, invoiceId: inv, amount: 5000, paymentMethodToken: 'tok_good', retryCount: 1,
      });
      expect(charge).toHaveBeenCalledTimes(1);
      expect(chased()).toEqual({ events: [], jobs: 0 });
      expect(email).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    });

    it('is not chased after a renewal', async () => {
      const charge = declineAfterPartPayment();
      const { sub } = await setup('retrying', '0');
      const dueAt = new Date(Date.now() - 3_600_000);
      await db.update(SubscriptionsTable).set({ state: 'active', next_billing_at: dueAt }).where(eq(SubscriptionsTable.id, sub));
      await new BillingService(new BillingHelper(), new GlobalLogger('test')).processCharge(
        { subscriptionId: sub, customerId: cus, planId: pln, merchantId: mer, idemKey: renewalKey(sub, dueAt) },
        createBillingHandler(mer),
      );
      expect(charge).toHaveBeenCalledTimes(1);
      expect(chased()).toEqual({ events: [], jobs: 0 });
    });
  });

  it('shows and collects only what is still owed', async () => {
    const open = vi.spyOn(MockNombaClient.prototype, 'createVirtualAccount');
    const { sub } = await setup('va_fallback');
    expect((await call('get', `/v1/recovery/${sub}`)).body.amount_due_naira).toBe(20);
    expect((await call('post', `/v1/recovery/${sub}/transfer-account`)).body.amount_naira).toBe(20);
    expect(open.mock.calls.map(([o]) => o.amount)).toEqual([2000]);
  });

  it.each(['retrying', 'va_fallback', 'ussd_fallback', 'whatsapp_fallback'] as const)('can be settled by a person from %s', async (from) => {
    const email = vi.spyOn(RailOrchestrator.prototype, 'sendPaymentRecoveredEmail').mockResolvedValue(undefined);
    const { sub, inv, state } = await setup(from);
    expect((await call('post', `/v1/actions/${sub}/mark-recovered`, { reason: 'rest waived' })).status).toBe(200);
    expect(await state()).toBe('active');
    const [invoice] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, inv));
    expect(invoice).toMatchObject({ status: 'paid', amount_paid: '3000.00' });
    expect(email.mock.calls.map(([e]) => e.amount)).toEqual([3000]); // what we really received
  });
});

describe('two requests to retry the card at once', () => {
  it('charge it once, and the other is told a charge is in progress, not that it was declined', async () => {
    const { sub, state } = await setup('retrying', '0');
    // Hold both until each has read the subscription as waiting for a retry.
    let arrived = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => (release = resolve));
    const wait = async () => {
      if (++arrived === 2) release();
      await both;
      return undefined;
    };
    queue.getJob.mockImplementationOnce(wait).mockImplementationOnce(wait);
    // The charge finishes only after the other request has been answered.
    let finish!: () => void;
    const answered = new Promise<void>((resolve) => (finish = resolve));
    const charge = vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockImplementation(async () => {
      await answered;
      return { status: 'succeeded', chargeId: `ch_${sub}`, processedAt: '2026-12-25T10:00:00Z' };
    });

    const requests = [1, 2].map(() => call('post', `/v1/recovery/${sub}/retry-now`).then((res) => res));
    const first = await Promise.race(requests);
    finish();
    const replies = await Promise.all(requests);

    expect([first.status, first.body.error?.code]).toEqual([409, 'CHARGE_IN_PROGRESS']);
    expect(replies.map((r) => r.body.outcome).filter(Boolean)).toEqual(['paid']);
    expect(charge).toHaveBeenCalledTimes(1);
    expect(await state()).toBe('active');
  });
});
