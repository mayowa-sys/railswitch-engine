// Nomba webhook ingress: only signed events count, and each counts once.
// Requires a migrated Postgres.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createHmac } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { app } from '../../src/app.js';
import { serve } from '../support/serve.js';
import { captureLogs } from '../support/console-output.js';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { ProcessedEventsTable } from '../../src/schema/processed_events.schema.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';
import { accountReference, cardReference } from '../../src/rails/nomba-format.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { BillingHandler } from '../../src/rails/billing-handler.js';
import { SubscriptionWrapper } from '../../src/wrapper/subscription-wrapper.js';
import { DrizzleSubscriptionRepository } from '../../src/db/drizzle-repository.js';

const server = await serve(app);

vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: null }));
vi.mock('../../src/webhooks/emitter.js', () => ({ emitWebhooks: vi.fn(async () => undefined) }));

const SECRET = 'test-nomba-secret';
const run = Date.now().toString(36);
const mer = `mer_hook${run}`;
const cus = `cus_hook${run}`;
const pln = `pln_hook${run}`;
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'H', email: `h+${run}@hook.test`, company: 'H', password_hash: 'x' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@hook.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('NOMBA_WEBHOOK_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => pool.end());

type State = 'charging' | 'retrying' | 'va_fallback' | 'ussd_fallback' | 'whatsapp_fallback' | 'past_due' | 'cancelled';
async function setup(state: State) {
  const sub = `sub_hook${run}${n}`;
  const inv = `inv_hook${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state,
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  await db.insert(InvoicesTable).values({
    id: inv, merchant_id: mer, subscription_id: sub, amount: '5000', currency: 'NGN', status: 'open', due_date: new Date(),
  });
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));
  const transfer = state === 'va_fallback';
  const event = {
    event_type: 'payment_success',
    requestId: `req_${sub}`,
    data: {
      merchant: { userId: 'u1', walletId: 'w1' },
      ...(transfer ? {} : { order: { orderReference: cardReference(inv, 'attempt-1') } }),
      transaction: {
        transactionId: `txn_${sub}`,
        type: transfer ? 'vact_transfer' : 'online_checkout',
        time: '2026-12-24T10:00:00Z',
        responseCode: '',
        transactionAmount: 50, // naira
        ...(transfer ? { aliasAccountReference: accountReference(inv) } : {}),
      },
    },
  };
  const status = async () => ({
    state: (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]?.state,
    invoice: (await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, inv)))[0]?.status,
  });
  return { event, status, sub, inv };
}
type Event = Awaited<ReturnType<typeof setup>>['event'];

/** Signs the way Nomba documents it. */
function sign(e: Event, timestamp: string, secret = SECRET) {
  const t = e.data.transaction;
  const text = [
    e.event_type, e.requestId, e.data.merchant.userId, e.data.merchant.walletId,
    t.transactionId, t.type, t.time, t.responseCode, timestamp,
  ].join(':');
  return createHmac('sha256', secret).update(text).digest('base64');
}
function post(e: Event, headers: Record<string, string> = {}) {
  return request(server).post('/webhooks/nomba').set(headers).send(e);
}
const signed = (e: Event, at = '2026-12-24T10:00:05Z') => ({ 'nomba-signature': sign(e, at), 'nomba-timestamp': at });

describe('Nomba webhook signature', () => {
  it('refuses an event with no signature', async () => {
    const { event, status } = await setup('charging');
    expect((await post(event)).status).toBe(401);
    expect(await status()).toEqual({ state: 'charging', invoice: 'open' });
  });

  it('refuses an empty, forged or altered signature', async () => {
    const { event, status } = await setup('va_fallback');
    const at = '2026-12-24T10:00:05Z';
    expect((await post(event, { 'nomba-signature': '' })).status).toBe(401);
    expect((await post(event, { 'nomba-signature': sign(event, at, 'wrong'), 'nomba-timestamp': at })).status).toBe(401);
    expect((await post({ ...event, requestId: 'other' }, signed(event))).status).toBe(401);
    expect((await post(event, { ...signed(event), 'nomba-timestamp': '2026-12-25T00:00:00Z' })).status).toBe(401);
    expect(await status()).toEqual({ state: 'va_fallback', invoice: 'open' });
  });

  it("accepts Nomba's documented signature", async () => {
    const { event, status, inv } = await setup('va_fallback');
    expect((await post(event, signed(event))).status).toBe(200);
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    const [paid] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, inv));
    expect(Number(paid?.amount_paid)).toBe(5000); // ₦50 in kobo
  });

  it('refuses everything in production when no secret is configured', async () => {
    vi.stubEnv('NOMBA_WEBHOOK_SECRET', '');
    vi.stubEnv('NODE_ENV', 'production');
    const { event, status } = await setup('charging');
    expect((await post(event)).status).toBe(503);
    expect(await status()).toEqual({ state: 'charging', invoice: 'open' });
  });
});

describe('Nomba webhook replays', () => {
  it.each(['charging', 'va_fallback'] as const)('handles a repeated event once (%s)', async (state) => {
    const { event, status, sub } = await setup(state);
    expect((await post(event, signed(event))).body).toEqual({ status: 'ok' });
    // Nomba retries carry a new timestamp and signature but the same requestId.
    const again = await post(event, signed(event, '2026-12-24T10:01:00Z'));
    expect(again.body).toEqual({ status: 'ok', deduplicated: true });
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(emitWebhooks).toHaveBeenCalledTimes(1);
    const rows = await db.select().from(ProcessedEventsTable).where(eq(ProcessedEventsTable.idempotency_key, `nomba:${event.requestId}`));
    expect(rows.map((r) => [r.merchant_id, r.subscription_id])).toEqual([[mer, sub]]);
  });

  it.each(['charging', 'va_fallback'] as const)('tells the merchant once when copies arrive together (%s)', async (state) => {
    const { event, status } = await setup(state);
    const copies = await Promise.all([1, 2, 3, 4].map(() => post(event, signed(event))));
    // The losers wait for the winner, then see that the work is done.
    expect(copies.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    expect((await post(event, signed(event))).body).toEqual({ status: 'ok', deduplicated: true });
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(emitWebhooks).toHaveBeenCalledTimes(1);
  });
});

describe('a card payment confirmed late', () => {
  const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  /** Runs the card retry that was already scheduled, and counts real charges. */
  async function runRetry(sub: string, inv: string) {
    const nomba = new MockNombaClient();
    const charge = vi.spyOn(nomba, 'chargeCard');
    const wrapper = new SubscriptionWrapper({ repo: new DrizzleSubscriptionRepository(db, mer), logger: quiet });
    await new BillingHandler(wrapper, new RailOrchestrator({ nomba, logger: quiet })).retry({
      subscriptionId: sub, invoiceId: inv, amount: 5000, paymentMethodToken: 'tok_good', idempotencyKey: `late:${sub}:${n++}`,
    });
    return charge.mock.calls.length;
  }
  // Same event, but a card payment rather than a transfer.
  const cardEvent = (event: Event, inv: string) => ({
    ...event,
    data: {
      merchant: event.data.merchant,
      order: { orderReference: cardReference(inv, 'attempt-1') },
      transaction: { ...event.data.transaction, type: 'online_checkout', aliasAccountReference: undefined },
    },
  }) as Event;

  it('charges the card when nothing was paid (control)', async () => {
    const { sub, inv } = await setup('retrying');
    expect(await runRetry(sub, inv)).toBe(1);
  });

  it.each(['retrying', 'va_fallback', 'ussd_fallback', 'whatsapp_fallback', 'past_due'] as const)(
    'settles the cycle from %s and is never charged again',
    async (state) => {
      const { event, status, sub, inv } = await setup(state);
      const card = cardEvent(event, inv);
      expect((await post(card, signed(card))).status).toBe(200);
      expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
      expect(await runRetry(sub, inv)).toBe(0);
      expect(emitWebhooks).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['retrying', 'charging'] as const)("doesn't settle this cycle (%s) with a payment for an older invoice", async (state) => {
    const { event, sub, inv } = await setup(state);
    const older = `${inv}_old`;
    await db.insert(InvoicesTable).values({
      id: older, merchant_id: mer, subscription_id: sub, amount: '5000', currency: 'NGN', status: 'open', due_date: new Date(),
    });
    const card = cardEvent(event, older);
    expect((await post(card, signed(card))).status).toBe(200);
    const [row] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub));
    const [paid] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, older));
    const [current] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, inv));
    expect([row?.state, paid?.status, current?.status]).toEqual([state, 'paid', 'open']);
  });

  it("doesn't reopen a cancelled subscription", async () => {
    const { event, status, inv } = await setup('cancelled');
    const card = cardEvent(event, inv);
    expect((await post(card, signed(card))).status).toBe(200);
    expect(await status()).toEqual({ state: 'cancelled', invoice: 'paid' });
  });
});

describe('how much arrived', () => {
  /** The same transfer, for a different amount of naira. */
  const transfer = (event: Event, naira: number | undefined, requestId = event.requestId) => ({
    ...event, requestId, data: { ...event.data, transaction: { ...event.data.transaction, transactionAmount: naira } },
  }) as Event;
  const invoiceRow = async (inv: string) => (await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, inv)))[0]!;
  const told = () => vi.mocked(emitWebhooks).mock.calls.map(([w]) => w.event);

  it('records a short transfer, tells the merchant, and leaves the cycle unpaid', async () => {
    const { event, status, inv } = await setup('va_fallback');
    const short = transfer(event, 30);
    expect((await post(short, signed(short))).status).toBe(200);
    expect(await status()).toEqual({ state: 'va_fallback', invoice: 'open' });
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(3000);
    expect(vi.mocked(emitWebhooks).mock.calls.map(([w]) => w)).toEqual([
      expect.objectContaining({
        event: 'payment.short',
        data: expect.objectContaining({ invoice_id: inv, amount_received: 3000, amount_expected: 5000, amount_due: 2000 }),
      }),
    ]);

    expect((await post(short, signed(short))).body.deduplicated).toBe(true);
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(3000);
    expect(told()).toHaveLength(1);
  });

  it('adds up copies of one short transfer once, even when they arrive together', async () => {
    const { event, status, inv } = await setup('va_fallback');
    const short = transfer(event, 30);
    await Promise.all([1, 2, 3, 4].map(() => post(short, signed(short))));
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(3000);
    expect(await status()).toEqual({ state: 'va_fallback', invoice: 'open' });
    expect(told()).toEqual(['payment.short']);
  });

  it('settles the cycle once a second transfer covers the rest', async () => {
    const { event, status, inv } = await setup('va_fallback');
    for (const [naira, id] of [[30, 'a'], [20, 'b']] as const) {
      const part = transfer(event, naira, `${event.requestId}_${id}`);
      expect((await post(part, signed(part))).status).toBe(200);
    }
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(5000);
    expect(told()).toEqual(['payment.short', 'va.credited']);
  });

  it("doesn't settle a transfer whose amount Nomba left out", async () => {
    const { event, status } = await setup('va_fallback');
    const unknown = transfer(event, undefined);
    expect((await post(unknown, signed(unknown))).status).toBe(200);
    expect(await status()).toEqual({ state: 'va_fallback', invoice: 'open' });
  });

  it('settles an overpaid cycle, records all of it, and takes no fee on the excess', async () => {
    const { event, status, inv } = await setup('va_fallback');
    const over = transfer(event, 70);
    expect((await post(over, signed(over))).status).toBe(200);
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(await invoiceRow(inv)).toMatchObject({ amount_paid: '7000.00', metadata: { recovery_fee: 250 } });
  });

  it('records a second transfer for a paid cycle without announcing a second payment', async () => {
    const { event, status, inv } = await setup('va_fallback');
    await post(event, signed(event));
    const second = transfer(event, 50, `${event.requestId}_again`);
    expect((await post(second, signed(second))).status).toBe(200);
    await post(second, signed(second));
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(10_000);
    expect(told()).toEqual(['va.credited']);
  });

  it("doesn't call an exact payment short because the invoice has a fraction of a kobo", async () => {
    const { event, status, inv } = await setup('va_fallback');
    await db.update(InvoicesTable).set({ amount: '3333.33' }).where(eq(InvoicesTable.id, inv));
    const exact = transfer(event, 33.33); // what we asked Nomba to collect
    expect((await post(exact, signed(exact))).status).toBe(200);
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
  });

  it('announces one payment when two different transfers settle the cycle together', async () => {
    const { event, status, inv } = await setup('va_fallback');
    // Hold both until each has added its money, then let them race to settle.
    const settle = SubscriptionWrapper.prototype.processEvent;
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((resolve) => { release = resolve; });
    const spy = vi.spyOn(SubscriptionWrapper.prototype, 'processEvent').mockImplementation(async function (this: SubscriptionWrapper, input) {
      if (++waiting === 2) release();
      await both;
      return settle.call(this, input);
    });
    const other = transfer(event, 50, `${event.requestId}_other`);
    const replies = await Promise.all([post(event, signed(event)), post(other, signed(other))]);
    spy.mockRestore();
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(10_000);
    expect(told()).toEqual(['va.credited']);
  });

  it('still tells the merchant when we stopped between settling and telling', async () => {
    const { event, status } = await setup('va_fallback');
    const settle = SubscriptionWrapper.prototype.processEvent;
    const spy = vi.spyOn(SubscriptionWrapper.prototype, 'processEvent').mockImplementationOnce(async function (this: SubscriptionWrapper, input) {
      await settle.call(this, input);
      throw new Error('stopped here');
    });
    expect((await post(event, signed(event))).status).toBe(500);
    spy.mockRestore();
    expect(await status()).toEqual({ state: 'active', invoice: 'open' });
    expect((await post(event, signed(event))).status).toBe(200);
    expect(await status()).toEqual({ state: 'active', invoice: 'paid' });
    expect(told()).toEqual(['va.credited']);
  });

  it("doesn't clear this cycle with a transfer for an older invoice", async () => {
    const { event, sub, inv, status } = await setup('va_fallback');
    const older = `${inv}_old`;
    await db.insert(InvoicesTable).values({
      id: older, merchant_id: mer, subscription_id: sub, amount: '5000', currency: 'NGN', status: 'open', due_date: new Date(),
    });
    const late = { ...event, data: { ...event.data, transaction: { ...event.data.transaction, aliasAccountReference: accountReference(older) } } } as Event;
    expect((await post(late, signed(late))).status).toBe(200);
    expect(await status()).toEqual({ state: 'va_fallback', invoice: 'open' });
    expect(await invoiceRow(older)).toMatchObject({ status: 'open', amount_paid: '5000.00' });
  });

  it("doesn't settle a cycle with a short card payment either", async () => {
    const { event, status, inv } = await setup('retrying');
    const short = transfer(event, 30);
    expect((await post(short, signed(short))).status).toBe(200);
    expect(await status()).toEqual({ state: 'retrying', invoice: 'open' });
    expect(Number((await invoiceRow(inv)).amount_paid)).toBe(3000);
  });
});

describe('Nomba webhook logs', () => {
  it.each(['transfer.success', 'transfer.failed'])('names a %s event without copying it', async (event_type) => {
    const { event } = await setup('charging');
    const payout = {
      ...event, event_type,
      data: { ...event.data, customer: { senderName: 'Ada Obi', accountNumber: '0123456789' } },
    };
    const logs = captureLogs();
    expect((await post(payout, signed(payout))).status).toBe(200);
    expect(logs()).toContain(payout.requestId);
    expect(logs()).not.toMatch(/0123456789|Ada Obi/);
    vi.restoreAllMocks();
  });
});
