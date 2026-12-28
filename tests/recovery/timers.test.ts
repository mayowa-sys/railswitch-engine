// Recovery timers can fire after the customer has paid, or run twice. They must
// only act on the cycle they were started for. Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { SubscriptionWrapper } from '../../src/wrapper/subscription-wrapper.js';
import { DrizzleSubscriptionRepository } from '../../src/db/drizzle-repository.js';
import { createCascadeCoordinator } from '../../src/rails/billing-handler-dependencies.js';
import { captureLogs } from '../support/console-output.js';

// Like BullMQ, adding a job whose id already exists does nothing.
const queue = vi.hoisted(() => {
  const jobs = new Map<string, [name: string, data: object]>();
  return {
    jobs,
    add: async (name: string, data: object, opts: { jobId?: string } = {}) => {
      const id = opts.jobId ?? `auto-${jobs.size}`;
      if (!jobs.has(id)) jobs.set(id, [name, data]);
    },
    getJob: async (id: string) => jobs.get(id),
  };
});
vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: queue }));

const run = Date.now().toString(36);
const [mer, cus, pln] = ['mer', 'cus', 'pln'].map((p) => `${p}_timer${run}`) as [string, string, string];
let n = 0;

beforeAll(async () => {
  await db.insert(MerchantsTable).values({ id: mer, name: 'T', email: `t+${run}@timer.test`, company: 'T', password_hash: 'x' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@timer.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
});
beforeEach(() => {
  vi.restoreAllMocks();
  queue.jobs.clear();
});
afterAll(() => pool.end());

type State = 'active' | 'va_fallback' | 'whatsapp_fallback';
async function setup(state: State, ussdEnabled = false) {
  const sub = `sub_timer${run}${n}`;
  const inv = `inv_timer${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state,
    policy: { maxRetries: 3, ussdEnabled, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  const invoice = (id: string) => ({ id, merchant_id: mer, subscription_id: sub, amount: '5000', due_date: new Date() });
  await db.insert(InvoicesTable).values([invoice(inv), invoice(`${inv}_old`)]);
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));
  return {
    sub, inv, older: `${inv}_old`,
    state: async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]!.state,
    reminder: vi.spyOn(RailOrchestrator.prototype, 'sendDunningReminder').mockResolvedValue(undefined),
    message: vi.spyOn(RailOrchestrator.prototype, 'sendWhatsAppRecovery').mockResolvedValue(undefined),
    timers: createCascadeCoordinator(mer),
    /** The worker saved the new state and then stopped, so nothing else happened. */
    stopAfterSaving: () =>
      new SubscriptionWrapper({ repo: new DrizzleSubscriptionRepository(db, mer) }).processEvent({
        subscriptionId: sub, event: { type: 'VA_EXPIRED' }, idempotencyKey: `cascade:va_expired:${inv}`,
      }),
  };
}
const graceTimers = () => [...queue.jobs.values()].filter(([name]) => name === 'grace_expiry_check').map(([, data]) => data);

describe('when the grace period ends', () => {
  it('reminds a customer who still owes, once', async () => {
    const t = await setup('whatsapp_fallback');
    await t.timers.handleGraceExpiry(t.sub, mer, t.inv);
    await t.timers.handleGraceExpiry(t.sub, mer, t.inv);
    expect(await t.state()).toBe('past_due');
    expect(t.reminder).toHaveBeenCalledTimes(1);
  });

  it("doesn't tell a customer who has paid that they owe money", async () => {
    const t = await setup('active');
    await t.timers.handleGraceExpiry(t.sub, mer, t.inv);
    expect(await t.state()).toBe('active');
    expect(t.reminder).not.toHaveBeenCalled();
  });

  it("doesn't cut short the grace period of the next cycle", async () => {
    const t = await setup('whatsapp_fallback');
    await t.timers.handleGraceExpiry(t.sub, mer, t.older);
    expect(await t.state()).toBe('whatsapp_fallback');
    expect(t.reminder).not.toHaveBeenCalled();
  });

  it('is told which cycle it was started for', async () => {
    const t = await setup('whatsapp_fallback');
    await t.timers.initiateWhatsAppFallback(t.sub, t.inv);
    expect(graceTimers()).toEqual([{ subscriptionId: t.sub, merchantId: mer, invoiceId: t.inv }]);
  });
});

describe('when a transfer account expires', () => {
  // Subscriptions made through the API have USSD on, but Nomba can't send one.
  it.each([false, true])('messages the customer once, even if the timer runs twice (USSD on: %s)', async (ussdEnabled) => {
    const t = await setup('va_fallback', ussdEnabled);
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    expect(await t.state()).toBe('whatsapp_fallback');
    expect(t.message).toHaveBeenCalledTimes(1);
    expect(graceTimers()).toHaveLength(1);
  });

  it.each([false, true])('finishes the step when the worker stopped right after saving the state (USSD on: %s)', async (ussdEnabled) => {
    const t = await setup('va_fallback', ussdEnabled);
    await t.stopAfterSaving();
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    expect(t.message).toHaveBeenCalledTimes(1);
    expect(graceTimers()).toHaveLength(1);
  });

  it("doesn't message a customer who paid before the timer ran again", async () => {
    const t = await setup('va_fallback');
    await t.stopAfterSaving();
    await db.update(SubscriptionsTable).set({ state: 'active' }).where(eq(SubscriptionsTable.id, t.sub));
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    expect(t.message).not.toHaveBeenCalled();
    expect(graceTimers()).toEqual([]);
  });

  it('still starts the grace period when the message fails to send', async () => {
    const t = await setup('va_fallback');
    t.message.mockRejectedValue(new Error('WhatsApp is down'));
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    expect(graceTimers()).toHaveLength(1);
  });

  it("doesn't expire the account of the next cycle", async () => {
    const t = await setup('va_fallback');
    await t.timers.handleVAExpiry(t.sub, t.older, mer);
    expect(await t.state()).toBe('va_fallback');
    expect(t.message).not.toHaveBeenCalled();
  });
});

it("doesn't log the number of a transfer account it opens", async () => {
  const t = await setup('va_fallback');
  vi.spyOn(RailOrchestrator.prototype, 'createVirtualAccount').mockResolvedValue({
    vaId: 'va_1', accountNumber: '0123456789', bankName: 'Mock Bank', expiresAt: new Date().toISOString(),
  });
  const logs = captureLogs();
  expect(await t.timers.initiateVAFallback(t.sub, t.inv, 5000, mer)).toBe(true);
  expect(logs()).toContain(t.sub);
  expect(logs()).not.toContain('0123456789');
});
