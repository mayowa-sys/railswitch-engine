// Customers must read naira, not kobo. Requires a migrated Postgres.

import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { db, pool } from '../../src/db/client.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { RailOrchestrator } from '../../src/rails/orchestrator.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { getEmailTransport } from '../../src/rails/email-service.js';

const run = Date.now().toString(36);
const [mer, cus, pln, sub, inv] = ['mer', 'cus', 'pln', 'sub', 'inv'].map((p) => `${p}_msg${run}`) as [string, string, string, string, string];

beforeAll(async () => {
  const now = new Date();
  await db.insert(MerchantsTable).values({ id: mer, name: 'M', email: `m+${run}@msg.test`, company: 'M', password_hash: 'x' });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@msg.test', name: 'Ada' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 500_000, interval: 'monthly', interval_count: 1 });
  await db.insert(SubscriptionsTable).values({ id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state: 'retrying', current_period_start: now, current_period_end: now });
  await db.insert(InvoicesTable).values({ id: inv, merchant_id: mer, subscription_id: sub, amount: '500000', currency: 'NGN', status: 'open', due_date: now });
});
afterAll(() => pool.end());

it('says ₦5,000 in every email about a 500,000 kobo invoice', async () => {
  const send = vi.spyOn(getEmailTransport(), 'send').mockResolvedValue(undefined as never);
  const o = new RailOrchestrator({ nomba: new MockNombaClient(), logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } });
  const about = { customerId: cus, merchantId: mer, invoiceId: inv, amount: 500_000 };
  await o.sendPaymentFailedEmail(about);
  await o.sendPaymentRecoveredEmail(about);
  await o.sendDunningReminder({ ...about, dayNumber: 3 });
  const texts = send.mock.calls.map(([m]) => `${m.html} ${m.text}`);
  expect(texts).toHaveLength(3);
  for (const text of texts) {
    expect(text).toContain('₦5,000');
    expect(text).not.toContain('500,000');
  }
});
