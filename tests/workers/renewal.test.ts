// Renewals against a real database: each billing period is charged once, and
// the next period is charged again. Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { BillingHandler } from '../../src/rails/billing-handler.js';
import { SubscriptionWrapper } from '../../src/wrapper/subscription-wrapper.js';
import { DrizzleSubscriptionRepository } from '../../src/db/drizzle-repository.js';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { PaymentMethodsTable } from '../../src/schema/payment_methods.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { CreditsTable } from '../../src/schema/credits.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { BillingHelper, BillingService } from '../../src/workers/billing.worker.js';
import { billNow } from '../../src/subscriptions/bill-now.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';

// No queue: the test drives each charge job itself, and no worker starts.
vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: null }));
vi.mock('bullmq', () => ({ Worker: class {}, Queue: class { add() {} } }));
vi.mock('../../src/webhooks/emitter.js', () => ({ emitWebhooks: vi.fn(async () => undefined) }));

const HOUR = 3_600_000;
const run = Date.now().toString(36);
const mer = `mer_renew${run}`;
const cus = `cus_renew${run}`;
const pln = `pln_renew${run}`;
const pm = `pm_renew${run}`;
const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'R', email: `r+${run}@renew.test`, company: 'R', password_hash: 'x' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@renew.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
  await db.insert(PaymentMethodsTable).values({
    id: pm, customer_id: cus, merchant_id: mer, type: 'card', nomba_token: 'tok_good',
    last4: '4242', brand: 'visa', exp_month: '12', exp_year: '2030', is_default: true,
  });
});

beforeEach(() => vi.clearAllMocks());
afterAll(() => pool.end());

async function setup(dueAt: Date) {
  const id = `sub_renew${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id, merchant_id: mer, customer_id: cus, plan_id: pln, state: 'active',
    next_billing_at: dueAt, current_period_start: new Date(dueAt.getTime() - 30 * 24 * HOUR), current_period_end: dueAt,
  });
  const nomba = new MockNombaClient();
  const charge = vi.spyOn(nomba, 'chargeCard');
  const wrapper = new SubscriptionWrapper({ repo: new DrizzleSubscriptionRepository(db, mer), logger: quiet });
  const handler = new BillingHandler(wrapper, new RailOrchestrator({ nomba, logger: quiet }));
  const service = new BillingService(new BillingHelper(), quiet as never);
  const row = async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, id)))[0];
  const invoices = () => db.select().from(InvoicesTable).where(eq(InvoicesTable.subscription_id, id));
  // The job the poll (or bill-now) would queue for whatever is due right now.
  const dueJob = async () => {
    const d = billNow(await row());
    if (!d.ok) throw new Error(`nothing to bill: ${d.reason}`);
    return d.data;
  };
  const setDue = (at: Date) => db.update(SubscriptionsTable).set({ next_billing_at: at }).where(eq(SubscriptionsTable.id, id));
  const addCredit = (amount: string) =>
    db.insert(CreditsTable).values({ amount, merchant_id: mer, subscription_id: id, source: 'downgrade' });
  const creditUsed = async () =>
    (await db.select().from(CreditsTable).where(eq(CreditsTable.subscription_id, id))).map((c) => Number(c.amount_consumed));
  return { addCredit, creditUsed, id, charge, wrapper, handler, service, row, invoices, dueJob, setDue };
}

describe('subscription renewals', () => {
  it('charges the second renewal as well as the first', async () => {
    const t = await setup(new Date(Date.now() - 2 * HOUR));
    await t.service.processCharge(await t.dueJob(), t.handler);
    expect(t.charge).toHaveBeenCalledTimes(1);

    await t.setDue(new Date(Date.now() - HOUR)); // a month passes; the next renewal is due
    await t.service.processCharge(await t.dueJob(), t.handler);

    expect(t.charge).toHaveBeenCalledTimes(2);
    const refs = t.charge.mock.calls.map(([c]) => c.merchantTxRef);
    expect(new Set(refs).size).toBe(2);
    expect((await t.invoices()).map((i) => i.status)).toEqual(['paid', 'paid']);
    expect(emitWebhooks).not.toHaveBeenCalled();
  });

  it('charges once when the same renewal job runs twice', async () => {
    const t = await setup(new Date(Date.now() - HOUR));
    const job = await t.dueJob();
    await t.service.processCharge(job, t.handler);
    await t.service.processCharge(job, t.handler);

    expect(t.charge).toHaveBeenCalledTimes(1);
    expect(await t.invoices()).toHaveLength(1);
    expect(emitWebhooks).not.toHaveBeenCalled();
  });

  it('does not bill a recovered period again, and moves on to the next one', async () => {
    const t = await setup(new Date(Date.now() - HOUR));
    t.charge.mockResolvedValueOnce({ status: 'failed', reason: 'insufficient_funds', retryable: true });
    await t.service.processCharge(await t.dueJob(), t.handler);
    const [invoice] = await t.invoices();
    expect((await t.row()).state).toBe('retrying');
    expect(emitWebhooks).toHaveBeenCalledTimes(1); // the real failure

    await t.handler.retry({
      subscriptionId: t.id, invoiceId: invoice.id, amount: 5000, paymentMethodToken: 'tok_good', idempotencyKey: `retry:${t.id}`,
    });
    expect((await t.row()).state).toBe('active');
    expect(t.charge).toHaveBeenCalledTimes(2);

    await t.service.processCharge(await t.dueJob(), t.handler); // the next hourly poll
    expect(t.charge).toHaveBeenCalledTimes(2);
    expect(await t.invoices()).toHaveLength(1);
    expect(emitWebhooks).toHaveBeenCalledTimes(1);
    expect((await t.row()).next_billing_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it('charges the price minus the customer credit, and records that amount as paid', async () => {
    const t = await setup(new Date(Date.now() - HOUR));
    await t.addCredit('1500.50');
    await t.service.processCharge(await t.dueJob(), t.handler);

    expect(t.charge.mock.calls.map(([c]) => c.amount)).toEqual([3499.5]);
    const [invoice] = await t.invoices();
    expect(invoice).toMatchObject({ status: 'paid', amount: '3499.50', amount_paid: '3499.50' });
    expect(await t.creditUsed()).toEqual([1500.5]);
  });

  it('charges exactly the invoiced amount when the credit has fractions of a kobo', async () => {
    const t = await setup(new Date(Date.now() - HOUR));
    await t.addCredit('1666.666666');
    await t.service.processCharge(await t.dueJob(), t.handler);

    const [invoice] = await t.invoices();
    expect(t.charge.mock.calls[0][0].amount).toBe(Number(invoice.amount));
    expect(invoice.amount).toBe('3333.33');
  });

  it('does not touch the card when credit covers the renewal, and keeps the rest for next time', async () => {
    const t = await setup(new Date(Date.now() - 2 * HOUR));
    await t.addCredit('7000');
    await t.service.processCharge(await t.dueJob(), t.handler);

    expect(t.charge).not.toHaveBeenCalled();
    expect((await t.invoices())[0]).toMatchObject({ status: 'paid', amount: '0.00', amount_paid: '0.00' });
    expect(await t.creditUsed()).toEqual([5000]);
    expect(await t.row()).toMatchObject({ state: 'active' });
    expect(emitWebhooks).not.toHaveBeenCalled();

    await t.setDue(new Date(Date.now() - HOUR));
    await t.service.processCharge(await t.dueJob(), t.handler);
    expect(t.charge.mock.calls.map(([c]) => c.amount)).toEqual([3000]);
    expect(await t.creditUsed()).toEqual([7000]);
  });

  it('recognises a period already billed under the old key, so deploying cannot charge it twice', async () => {
    const t = await setup(new Date(Date.now() - HOUR));
    const [old] = await db
      .insert(InvoicesTable)
      .values({ subscription_id: t.id, merchant_id: mer, amount: '5000', status: 'paid', due_date: new Date() })
      .returning();
    for (const [event, key] of [
      [{ type: 'CYCLE_BOUNDARY_REACHED', invoiceId: old.id }, 'cycle'],
      [{ type: 'CHARGE_SUCCEEDED', chargeId: 'ch_old' }, 'succeeded'],
    ] as const) {
      await t.wrapper.processEvent({ subscriptionId: t.id, event, idempotencyKey: `billing:${t.id}:${key}` });
    }
    await t.service.processCharge(await t.dueJob(), t.handler);

    expect(t.charge).not.toHaveBeenCalled();
    expect(await t.invoices()).toHaveLength(1);
    expect((await t.row()).next_billing_at!.getTime()).toBeGreaterThan(Date.now());
  });
});
