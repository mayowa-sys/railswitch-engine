// Webhooks to merchants. Each event is stored with one delivery per active
// endpoint, signed with that endpoint's own secret and retried until it arrives.

import { createHmac } from 'node:crypto';
import { db, runAsSystem } from '../db/client.js';
import { WebhookEndpointsTable } from '../schema/webhook_endpoints.schema.js';
import { WebhookEventsTable, WebhookDeliveryAttemptsTable } from '../schema/webhook_events.schema.js';
import { and, eq, lte, ne } from 'drizzle-orm';
import { GlobalLogger } from '../utils/logger.js';

const logger = new GlobalLogger('Webhooks');

/** How long to wait before the next attempt, by the number of attempts made. */
const RETRY_BACKOFF_MS = [0, 30_000, 120_000, 600_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 86_400_000];
const MAX_ATTEMPTS = 9;
const RETRY_BATCH = 25;

interface WebhookPayload {
  event: string;
  data: Record<string, unknown>;
  merchant_id: string;
}

type Delivery = typeof WebhookDeliveryAttemptsTable.$inferSelect;
type Endpoint = typeof WebhookEndpointsTable.$inferSelect;

function signPayload(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex');
}

/** A query error's message lists its parameters, which can include an account number. Log its cause. */
function withoutParameters(err: unknown): unknown {
  return (err as Error)?.cause ?? err;
}

/**
 * Tell a merchant about an event. This never throws and never waits for the
 * merchant's server, so it can't hold up a charge or a state change.
 */
export async function emitWebhooks({ event, data, merchant_id }: WebhookPayload): Promise<void> {
  try {
    const [stored] = await db.insert(WebhookEventsTable).values({ merchant_id, event, payload: data }).returning();
    const endpoints = await db
      .select()
      .from(WebhookEndpointsTable)
      .where(and(eq(WebhookEndpointsTable.merchant_id, merchant_id), eq(WebhookEndpointsTable.status, 'active')));
    if (!stored || endpoints.length === 0) return;

    // Stored as pending before the first send: if this process stops, the retry job sends it.
    const next_attempt_at = new Date(Date.now() + RETRY_BACKOFF_MS[1]!);
    const deliveries = await db
      .insert(WebhookDeliveryAttemptsTable)
      .values(endpoints.map(({ id }) => ({ endpoint_id: id, event_id: stored.id, merchant_id, next_attempt_at })))
      .returning();

    for (const delivery of deliveries) {
      const endpoint = endpoints.find(({ id }) => id === delivery.endpoint_id)!;
      runAsSystem(() => deliver(delivery, endpoint, event, data)).catch((err) =>
        logger.error('Failed to record a webhook delivery', withoutParameters(err), { event, deliveryId: delivery.id }),
      );
    }
  } catch (err) {
    logger.error('Failed to emit a webhook', withoutParameters(err), { event, merchantId: merchant_id });
  }
}

/** Send one delivery and record how it went. */
async function deliver(delivery: Delivery, endpoint: Endpoint, event: string, data: unknown): Promise<void> {
  const body = JSON.stringify({ event, data });
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'RailSwitch-Signature': signPayload(body, endpoint.secret) },
    body,
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null); // no connection, or no answer in time

  const now = new Date();
  const attempts = delivery.attempts + 1;
  const status = response?.ok ? 'delivered' : attempts >= MAX_ATTEMPTS ? 'failed' : 'pending';
  await db
    .update(WebhookDeliveryAttemptsTable)
    .set({
      status,
      attempts,
      status_code: response?.status ?? null,
      delivered_at: status === 'delivered' ? now : null,
      next_attempt_at: status === 'pending' ? new Date(now.getTime() + RETRY_BACKOFF_MS[attempts]!) : null,
    })
    .where(eq(WebhookDeliveryAttemptsTable.id, delivery.id));

  if (response) {
    await db.update(WebhookEndpointsTable).set({ last_delivery_at: now }).where(eq(WebhookEndpointsTable.id, endpoint.id));
  }
  if (status === 'failed') await markFailing(endpoint.id);
}

/** Stop sending new events to an endpoint once three deliveries have used up every attempt. */
async function markFailing(endpointId: string): Promise<void> {
  const failures = await db
    .select({ id: WebhookDeliveryAttemptsTable.id })
    .from(WebhookDeliveryAttemptsTable)
    .where(and(eq(WebhookDeliveryAttemptsTable.endpoint_id, endpointId), eq(WebhookDeliveryAttemptsTable.status, 'failed')))
    .limit(3);
  if (failures.length < 3) return;
  await db
    .update(WebhookEndpointsTable)
    .set({ status: 'failing' })
    .where(and(eq(WebhookEndpointsTable.id, endpointId), eq(WebhookEndpointsTable.status, 'active')));
}

let retrying = false;

/**
 * Send every delivery that is due again, oldest first. Called every 5 minutes.
 * A batch is sent at once, so a slow server holds the others up for 10 seconds at most.
 */
export async function retryPendingDeliveries(): Promise<void> {
  if (retrying) return; // the last run is still working through a backlog
  retrying = true;
  try {
    const dueBy = new Date();
    let sent: number;
    do {
      const batch = await db
        .select({ delivery: WebhookDeliveryAttemptsTable, endpoint: WebhookEndpointsTable, event: WebhookEventsTable })
        .from(WebhookDeliveryAttemptsTable)
        .innerJoin(WebhookEndpointsTable, eq(WebhookEndpointsTable.id, WebhookDeliveryAttemptsTable.endpoint_id))
        .innerJoin(WebhookEventsTable, eq(WebhookEventsTable.id, WebhookDeliveryAttemptsTable.event_id))
        .where(
          and(
            eq(WebhookDeliveryAttemptsTable.status, 'pending'),
            lte(WebhookDeliveryAttemptsTable.next_attempt_at, dueBy),
            ne(WebhookEndpointsTable.status, 'disabled'),
          ),
        )
        .orderBy(WebhookDeliveryAttemptsTable.next_attempt_at)
        .limit(RETRY_BATCH);
      await Promise.all(batch.map(({ delivery, endpoint, event }) => deliver(delivery, endpoint, event.event, event.payload)));
      sent = batch.length;
    } while (sent === RETRY_BATCH);
  } finally {
    retrying = false;
  }
}
