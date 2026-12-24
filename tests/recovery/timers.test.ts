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
import { createCascadeCoordinator } from '../../src/rails/billing-handler-dependencies.js';

const queue = vi.hoisted(() => ({ add: vi.fn(async (_name: string, _data: object) => undefined), getJob: vi.fn() }));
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
  queue.add.mockClear();
});
afterAll(() => pool.end());

type State = 'active' | 'va_fallback' | 'whatsapp_fallback';
async function setup(state: State) {
  const sub = `sub_timer${run}${n}`;
  const inv = `inv_timer${run}${n++}`;
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state,
    policy: { maxRetries: 3, ussdEnabled: false, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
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
  };
}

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
    expect(queue.add.mock.calls.map(([name, data]) => [name, data])).toEqual([
      ['grace_expiry_check', { subscriptionId: t.sub, merchantId: mer, invoiceId: t.inv }],
    ]);
  });
});

describe('when a transfer account expires', () => {
  it('messages the customer once, even if the timer runs twice', async () => {
    const t = await setup('va_fallback');
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    await t.timers.handleVAExpiry(t.sub, t.inv, mer);
    expect(await t.state()).toBe('whatsapp_fallback');
    expect(t.message).toHaveBeenCalledTimes(1);
  });

  it("doesn't expire the account of the next cycle", async () => {
    const t = await setup('va_fallback');
    await t.timers.handleVAExpiry(t.sub, t.older, mer);
    expect(await t.state()).toBe('va_fallback');
    expect(t.message).not.toHaveBeenCalled();
  });
});
