// Webhooks to merchants, received by a real HTTP server: signed with the
// endpoint's own secret, sent once, retried, and never in the way of billing.
// Requires a migrated Postgres.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createHmac, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { app } from '../../src/app.js';
import { serve } from '../support/serve.js';
import { db, pool, runAsTenant } from '../../src/db/client.js';
import { hashApiKey } from '../../src/middleware/api-key.js';
import { ApiKeysTable } from '../../src/schema/api_keys.schema.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { CustomersTable } from '../../src/schema/customers.schema.js';
import { PlansTable } from '../../src/schema/plans.schema.js';
import { SubscriptionsTable } from '../../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../../src/schema/invoices.schema.js';
import { WebhookEndpointsTable } from '../../src/schema/webhook_endpoints.schema.js';
import { WebhookDeliveryAttemptsTable, WebhookEventsTable } from '../../src/schema/webhook_events.schema.js';
import { MockNombaClient } from '../../src/rails/mock-nomba-client.js';
import { createCascadeCoordinator } from '../../src/rails/billing-handler-dependencies.js';
import { emitWebhooks, retryPendingDeliveries } from '../../src/webhooks/emitter.js';

vi.mock('../../src/queues/billings.queue.js', () => ({ BillingsQueue: null }));

const api = await serve(app);
const run = Date.now().toString(36);
let n = 0;

interface Received { headers: IncomingHttpHeaders; body: string; event: string; data: Record<string, unknown> }
const inbox = new Map<string, Received[]>();
/** What the merchant's server replies; undefined means it never answers. */
let reply: number | undefined = 200;
/** Paths whose server waits for this before it replies. */
const hold = new Map<string, Promise<void>>();
let receiver: Server;
let url: string;

beforeAll(async () => {
  receiver = await serve((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body) as Pick<Received, 'event' | 'data'>;
      inbox.set(req.url!, [...(inbox.get(req.url!) ?? []), { headers: req.headers, body, ...parsed }]);
      void Promise.resolve(hold.get(req.url!)).then(() => reply && res.writeHead(reply).end());
    });
  });
  url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
});
beforeEach(() => {
  vi.restoreAllMocks();
  reply = 200;
  hold.clear();
});
afterAll(async () => {
  receiver.closeAllConnections();
  await pool.end();
});

/** A merchant with one endpoint, and a subscription due its first card retry. */
async function setup() {
  const [mer, cus, pln, sub, inv] = ['mer', 'cus', 'pln', 'sub', 'inv'].map((p) => `${p}_emit${run}${n}`) as [string, string, string, string, string];
  const path = `/${n++}`;
  const secret = `whsec_${randomBytes(12).toString('hex')}`;
  const key = `sk_test_${mer}__${randomBytes(16).toString('base64url')}`;
  await db.insert(MerchantsTable).values({ id: mer, name: 'E', email: `${mer}@emit.test`, company: 'E', password_hash: 'x' });
  await db.insert(ApiKeysTable).values({ merchant_id: mer, key_hash: hashApiKey(key), key_prefix: key.slice(0, 22), type: 'test' });
  await db.insert(WebhookEndpointsTable).values({ merchant_id: mer, url: url + path, secret });
  await db.insert(CustomersTable).values({ id: cus, merchant_id: mer, email: 'ada@emit.test' });
  await db.insert(PlansTable).values({ id: pln, merchant_id: mer, name: 'Gym', amount: 5000, interval: 'monthly', interval_count: 1 });
  await db.insert(SubscriptionsTable).values({
    id: sub, merchant_id: mer, customer_id: cus, plan_id: pln, state: 'retrying', retry_count: 1,
    policy: { maxRetries: 3, ussdEnabled: false, graceHours: 72, baseDelayMinutes: 60, maxDelayHours: 72 },
    current_period_start: new Date(), current_period_end: new Date(Date.now() + 30 * 86_400_000),
  });
  await db.insert(InvoicesTable).values({ id: inv, merchant_id: mer, subscription_id: sub, amount: '5000', due_date: new Date() });
  await db.update(SubscriptionsTable).set({ current_invoice_id: inv }).where(eq(SubscriptionsTable.id, sub));

  const received = () => inbox.get(path) ?? [];
  const names = () => received().map((r) => r.event).sort();
  const decline = async (retryable: boolean) => {
    vi.spyOn(MockNombaClient.prototype, 'chargeCard').mockResolvedValue({
      status: 'failed', reason: retryable ? 'insufficient_funds' : 'card_expired', retryable, processedAt: '2026-12-24T10:00:00Z',
    });
    await createCascadeCoordinator(mer).processRetry({
      subscriptionId: sub, invoiceId: inv, amount: 5000, paymentMethodToken: 'tok', retryCount: 1,
    });
  };
  const deliveries = () => db.select().from(WebhookDeliveryAttemptsTable).where(eq(WebhookDeliveryAttemptsTable.merchant_id, mer));
  /** Holds the merchant's server back. Call the result to let it reply. */
  const holdReplies = () => {
    let answer = () => {};
    hold.set(path, new Promise((resolve) => { answer = resolve; }));
    return answer;
  };
  /** Deliveries of one event that are waiting for the retry job. */
  const queueDeliveries = async (count: number, next_attempt_at: Date) => {
    const [endpoint] = await db.select().from(WebhookEndpointsTable).where(eq(WebhookEndpointsTable.merchant_id, mer));
    const [event] = await db.insert(WebhookEventsTable).values({ merchant_id: mer, event: 'payment.failed', payload: { n: 1 } }).returning();
    await db.insert(WebhookDeliveryAttemptsTable).values(
      Array.from({ length: count }, () => ({ merchant_id: mer, endpoint_id: endpoint!.id, event_id: event!.id, attempts: 1, next_attempt_at })),
    );
  };
  const state = async () => (await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub)))[0]!.state;
  return { mer, sub, inv, secret, key, received, names, decline, deliveries, state, holdReplies, queueDeliveries };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 250));

describe('webhooks to merchants', () => {
  it("signs every event with the endpoint's own secret, cascade events included", async () => {
    const t = await setup();
    await t.decline(true);
    await vi.waitFor(() => expect(t.names()).toEqual(['cascade.retrying', 'payment.failed']));
    for (const { headers, body } of t.received()) {
      expect(headers['railswitch-signature']).toBe(createHmac('sha256', t.secret).update(body).digest('hex'));
    }
    const cascade = t.received().find((r) => r.event === 'cascade.retrying')!;
    expect(cascade.data).toEqual({ subscriptionId: t.sub, invoiceId: t.inv, retryCount: 2 });
  });

  it('announces a transfer account once, with its details', async () => {
    const t = await setup();
    await t.decline(false);
    await vi.waitFor(() => expect(t.names()).toContain('cascade.va_fallback'));
    await settle();
    expect(t.names()).toEqual(['cascade.va_fallback', 'payment.failed']);
    expect(t.received().find((r) => r.event === 'cascade.va_fallback')!.data).toMatchObject({
      subscriptionId: t.sub, invoiceId: t.inv, bankName: 'Nomba', vaAccountNumber: expect.stringMatching(/^\d{10}$/),
    });
  });

  it('still announces the move to transfer when the account could not be opened', async () => {
    const t = await setup();
    vi.spyOn(MockNombaClient.prototype, 'createVirtualAccount').mockRejectedValue(new Error('Nomba is down'));
    await t.decline(false);
    await settle();
    expect(t.names()).toEqual(['cascade.va_fallback', 'payment.failed']);
  });

  it('records the delivery of an event sent from an API request', async () => {
    const t = await setup();
    const res = await request(api).post(`/v1/actions/${t.sub}/mark-recovered`).set('Authorization', `Bearer ${t.key}`).send({ reason: 'cash' });
    expect(res.status).toBe(200);
    await vi.waitFor(async () => expect(await t.deliveries()).toEqual([expect.objectContaining({ status: 'delivered', status_code: 200, attempts: 1 })]));
    expect(t.received().map(({ event, data }) => ({ event, data }))).toEqual([
      { event: 'cascade.recovered', data: { subscriptionId: t.sub, reason: 'cash' } },
    ]);
  });

  it('records a slow delivery after the request, when its connection serves another merchant', async () => {
    const [t, other] = [await setup(), await setup()];
    const answer = t.holdReplies();
    await runAsTenant(t.mer, () => emitWebhooks({ event: 'cascade.recovered', data: {}, merchant_id: t.mer }));
    await vi.waitFor(() => expect(t.received()).toHaveLength(1));

    await runAsTenant(other.mer, async () => {
      answer();
      await settle();
    });
    expect((await t.deliveries())[0]?.status).toBe('delivered');
  });

  it("doesn't make billing wait for a merchant's slow server", async () => {
    const t = await setup();
    reply = undefined;
    const started = Date.now();
    await t.decline(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await t.state()).toBe('retrying');
  });

  it('never fails the work that caused the event', async () => {
    await expect(emitWebhooks({ event: 'cascade.past_due', data: {}, merchant_id: 'no_such_merchant' })).resolves.toBeUndefined();
  });

  it("retries when the merchant's server returns an error", async () => {
    const t = await setup();
    reply = 503;
    await emitWebhooks({ event: 'payment.failed', data: { n: 1 }, merchant_id: t.mer });
    await vi.waitFor(async () => expect((await t.deliveries())[0]).toMatchObject({ status: 'pending', status_code: 503, attempts: 1 }));

    await retryPendingDeliveries(); // not due yet
    expect(t.received()).toHaveLength(1);

    reply = 200;
    await db.update(WebhookDeliveryAttemptsTable).set({ next_attempt_at: new Date(0) }).where(eq(WebhookDeliveryAttemptsTable.merchant_id, t.mer));
    await retryPendingDeliveries();
    expect((await t.deliveries())[0]).toMatchObject({ status: 'delivered', attempts: 2 });
    expect(new Set(t.received().map((r) => r.body)).size).toBe(1);
  });

  it('sends a delivery again when the merchant asks for a replay, even after the last attempt', async () => {
    const t = await setup();
    await emitWebhooks({ event: 'payment.failed', data: { n: 1 }, merchant_id: t.mer });
    await vi.waitFor(async () => expect((await t.deliveries())[0]?.status).toBe('delivered'));
    const [delivery] = await t.deliveries();
    await db.update(WebhookDeliveryAttemptsTable).set({ status: 'failed', attempts: 9 }).where(eq(WebhookDeliveryAttemptsTable.id, delivery!.id));

    const res = await request(api).post(`/v1/webhooks/deliveries/${delivery!.id}/replay`).set('Authorization', `Bearer ${t.key}`);
    expect(res.body.replayed).toBe(true);
    await retryPendingDeliveries();
    expect(t.received()).toHaveLength(2);
    expect((await t.deliveries())[0]?.status).toBe('delivered');
  });

  describe('the retry job', () => {
    const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

    it("isn't blocked by deliveries that aren't due, or whose endpoint is disabled", async () => {
      const [waiting, disabled, due] = [await setup(), await setup(), await setup()];
      await waiting.queueDeliveries(30, minutesAgo(-60));
      await disabled.queueDeliveries(30, minutesAgo(60));
      await db.update(WebhookEndpointsTable).set({ status: 'disabled' }).where(eq(WebhookEndpointsTable.merchant_id, disabled.mer));
      await due.queueDeliveries(1, minutesAgo(1));

      await retryPendingDeliveries();
      expect(due.received()).toHaveLength(1);
      expect(waiting.received()).toEqual([]);
      expect(disabled.received()).toEqual([]);
    });

    it('sends to other merchants while one server is slow', async () => {
      const [slow, quick] = [await setup(), await setup()];
      const answer = slow.holdReplies();
      await slow.queueDeliveries(3, minutesAgo(60));
      await quick.queueDeliveries(1, minutesAgo(1));

      const job = retryPendingDeliveries();
      await vi.waitFor(() => expect(quick.received()).toHaveLength(1)).finally(answer);
      await job;
      expect(slow.received()).toHaveLength(3);
    });

    it('sends every due delivery once, however many are waiting', async () => {
      const t = await setup();
      await t.queueDeliveries(60, minutesAgo(1));
      await Promise.all([retryPendingDeliveries(), retryPendingDeliveries()]);
      expect(t.received()).toHaveLength(60);
      expect((await t.deliveries()).every((d) => d.status === 'delivered')).toBe(true);
    });
  });
});
