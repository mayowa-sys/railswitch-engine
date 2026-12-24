//
// Seeds the Payday voice-agent demo: one merchant (FitHub), one customer (Ada)
// whose ₦5,000 monthly renewal failed with insufficient funds and is waiting
// for a retry, plus a webhook endpoint that delivers payment events to the
// voice agent.
//
// Safe to re-run: the demo merchant is reused and Ada's cycle is reset.
// A fresh API key and webhook secret are written to the env file given by
// --env-out (never printed), so the voice agent can pick them up.
//
//   npx tsx scripts/seed-voice-demo.ts \
//     --env-out ../payday-voice/.env \
//     --webhook-url http://localhost:8080/webhooks/railswitch \
//     --railswitch-url http://localhost:3001 \
//     [--phone +234...]   # where the WhatsApp messages go (your own phone)

import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import bcrypt from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/client.js';
import { MerchantsTable } from '../src/schema/merchants.schema.js';
import { CustomersTable } from '../src/schema/customers.schema.js';
import { PlansTable } from '../src/schema/plans.schema.js';
import { PaymentMethodsTable } from '../src/schema/payment_methods.schema.js';
import { SubscriptionsTable } from '../src/schema/subscriptions.schema.js';
import { InvoicesTable } from '../src/schema/invoices.schema.js';
import { ApiKeysTable } from '../src/schema/api_keys.schema.js';
import { WebhookEndpointsTable } from '../src/schema/webhook_endpoints.schema.js';
import { hashApiKey } from '../src/middleware/api-key.js';

const DEMO_EMAIL = 'voice-demo@fithub.example';
const AMOUNT_KOBO = 500_000; // ₦5,000

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function upsertEnv(path: string, values: Record<string, string>) {
  const lines = existsSync(path) ? readFileSync(path, 'utf8').split('\n') : [];
  const kept = lines.filter((l) => !Object.keys(values).some((k) => l.startsWith(`${k}=`)));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  for (const [k, v] of Object.entries(values)) kept.push(`${k}=${v}`);
  writeFileSync(path, kept.join('\n') + '\n', { mode: 0o600 });
}

async function main() {
  const envOut = arg('env-out');
  const webhookUrl = arg('webhook-url') ?? 'http://localhost:8080/webhooks/railswitch';
  const railswitchUrl = arg('railswitch-url') ?? `http://localhost:${process.env.PORT ?? 3001}`;
  if (!envOut) throw new Error('--env-out is required');

  let [merchant] = await db.select().from(MerchantsTable).where(eq(MerchantsTable.email, DEMO_EMAIL)).limit(1);
  if (!merchant) {
    [merchant] = await db
      .insert(MerchantsTable)
      .values({
        name: 'FitHub',
        email: DEMO_EMAIL,
        company: 'FitHub',
        password_hash: await bcrypt.hash(randomBytes(24).toString('hex'), 10),
      })
      .returning();
  }
  if (!merchant) throw new Error('could not create merchant');
  const merchantId = merchant.id;

  let [plan] = await db.select().from(PlansTable).where(eq(PlansTable.merchant_id, merchantId)).limit(1);
  if (!plan) {
    [plan] = await db
      .insert(PlansTable)
      .values({ merchant_id: merchantId, name: 'monthly membership', amount: AMOUNT_KOBO, interval: 'monthly', interval_count: 1 })
      .returning();
  }

  let [customer] = await db.select().from(CustomersTable).where(eq(CustomersTable.merchant_id, merchantId)).limit(1);
  if (customer && arg('phone')) {
    await db.update(CustomersTable).set({ phone: arg('phone') }).where(eq(CustomersTable.id, customer.id));
  }
  if (!customer) {
    [customer] = await db
      .insert(CustomersTable)
      .values({ merchant_id: merchantId, email: 'ada@example.com', name: 'Ada Okafor', phone: arg('phone') ?? null })
      .returning();
  }
  if (!plan || !customer) throw new Error('could not create plan or customer');

  const [card] = await db
    .select()
    .from(PaymentMethodsTable)
    .where(and(eq(PaymentMethodsTable.customer_id, customer.id), eq(PaymentMethodsTable.is_default, true)))
    .limit(1);
  if (!card) {
    // The mock Nomba client declines tokens containing "insufficient" with insufficient_funds.
    await db.insert(PaymentMethodsTable).values({
      merchant_id: merchantId,
      customer_id: customer.id,
      type: 'card',
      nomba_token: 'tok_insufficient_demo',
      last4: '4242',
      brand: 'verve',
      exp_month: '08',
      exp_year: '2028',
      is_default: true,
    });
  }

  const now = new Date();
  const periodEnd = new Date(now.getTime() + 30 * 86_400_000);
  const reset = {
    state: 'retrying' as const,
    retry_count: 1,
    last_failure_reason: 'insufficient_funds',
    last_failure_retryable: true,
    va_id: null,
    va_expires_at: null,
    metadata: {},
    current_period_start: now,
    current_period_end: periodEnd,
  };

  let [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.customer_id, customer.id)).limit(1);
  if (!sub) {
    [sub] = await db
      .insert(SubscriptionsTable)
      .values({ merchant_id: merchantId, customer_id: customer.id, plan_id: plan.id, ...reset })
      .returning();
  }
  if (!sub) throw new Error('could not create subscription');

  // A fresh open invoice for each run, so earlier demo payments don't count.
  const [invoice] = await db
    .insert(InvoicesTable)
    .values({
      merchant_id: merchantId,
      subscription_id: sub.id,
      amount: String(AMOUNT_KOBO),
      currency: 'NGN',
      status: 'pending_retry',
      due_date: now,
    })
    .returning();
  if (!invoice) throw new Error('could not create invoice');
  await db
    .update(SubscriptionsTable)
    .set({ ...reset, current_invoice_id: invoice.id, version: sub.version + 1 })
    .where(eq(SubscriptionsTable.id, sub.id));

  const rawKey = `sk_test_${merchantId}__${randomBytes(20).toString('base64url')}`;
  await db.insert(ApiKeysTable).values({
    merchant_id: merchantId,
    key_hash: hashApiKey(rawKey),
    key_prefix: rawKey.slice(0, 22),
    type: 'test',
  });

  const webhookSecret = `whsec_${randomBytes(24).toString('hex')}`;
  const [endpoint] = await db
    .select()
    .from(WebhookEndpointsTable)
    .where(eq(WebhookEndpointsTable.merchant_id, merchantId))
    .limit(1);
  if (endpoint) {
    await db
      .update(WebhookEndpointsTable)
      .set({ url: webhookUrl, secret: webhookSecret, status: 'active' })
      .where(eq(WebhookEndpointsTable.id, endpoint.id));
  } else {
    await db.insert(WebhookEndpointsTable).values({ merchant_id: merchantId, url: webhookUrl, secret: webhookSecret });
  }

  upsertEnv(envOut, {
    RAILSWITCH_URL: railswitchUrl,
    RAILSWITCH_API_KEY: rawKey,
    RAILSWITCH_WEBHOOK_SECRET: webhookSecret,
    // Lets the voice agent's transfer simulator sign events the way this engine expects.
    RAILSWITCH_NOMBA_WEBHOOK_SECRET: process.env.NOMBA_WEBHOOK_SECRET ?? '',
    DEMO_SUBSCRIPTION_ID: sub.id,
    DEMO_PLAN_ID: plan.id,
  });

  console.log(`Seeded ${sub.id} (invoice ${invoice.id}) for merchant ${merchantId}`);
  console.log(`Webhooks -> ${webhookUrl}; credentials written to ${envOut}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
