//
// Customer-recovery actions for agents acting on the customer's behalf
// (for example a voice agent on a call). Every action goes through the
// subscription state machine, so the exactly-once rules still hold:
// a paid cycle is never charged again, whichever channel the money came from.
//
//   GET  /v1/recovery/:id                    what the customer owes and why
//   POST /v1/recovery/:id/promise-to-pay     retry the card on a date the customer names
//   POST /v1/recovery/:id/transfer-account   one-time bank account for the exact amount
//   POST /v1/recovery/:id/retry-now          retry the card immediately
//   POST /v1/recovery/:id/pause              skip this cycle and pause (customer confirmed)
//   POST /v1/recovery/:id/cancel             cancel the subscription (customer confirmed)

import { Router, type Request, type Response } from 'express';
import { and, eq } from 'drizzle-orm';
import { db } from '../db/client.js';
import { SubscriptionsTable } from '../schema/subscriptions.schema.js';
import { InvoicesTable } from '../schema/invoices.schema.js';
import { PlansTable } from '../schema/plans.schema.js';
import { CustomersTable } from '../schema/customers.schema.js';
import { MerchantsTable } from '../schema/merchants.schema.js';
import { PaymentMethodsTable } from '../schema/payment_methods.schema.js';
import { DrizzleSubscriptionRepository } from '../db/drizzle-repository.js';
import { SubscriptionWrapper } from '../wrapper/subscription-wrapper.js';
import { BillingsQueue } from '../queues/billings.queue.js';
import { createCascadeCoordinator } from '../rails/billing-handler-dependencies.js';
import { koboToNaira } from '../rails/nomba-format.js';
import { retryJobId } from '../rails/cascade-coordinator.js';
import { amountDue, isUnderReview } from '../invoices/receipts.js';
import { checkPromiseDate, promiseJobId, readPromise, withoutPromise } from '../recovery/promise-to-pay.js';
import { GlobalLogger } from '../utils/logger.js';

const logger = new GlobalLogger('Recovery');
export const recoveryRouter = Router();

type Sub = typeof SubscriptionsTable.$inferSelect;

async function loadOwned(req: Request, res: Response): Promise<Sub | null> {
  const [sub] = await db
    .select()
    .from(SubscriptionsTable)
    .where(eq(SubscriptionsTable.id, req.params.id ?? ''))
    .limit(1);
  if (!sub || sub.merchant_id !== req.merchantId) {
    res.status(404).json({ error: { code: 'RESOURCE_NOT_FOUND', message: 'Subscription not found' } });
    return null;
  }
  return sub;
}

async function currentInvoice(sub: Sub) {
  if (!sub.current_invoice_id) return null;
  const [invoice] = await db
    .select()
    .from(InvoicesTable)
    .where(eq(InvoicesTable.id, sub.current_invoice_id))
    .limit(1);
  return invoice ?? null;
}

/** Part of the money has arrived, so the card must not be charged for the full amount. */
function refuseIfUnderReview(invoice: Awaited<ReturnType<typeof currentInvoice>>, res: Response): boolean {
  if (!isUnderReview(invoice)) return false;
  res.status(409).json({
    error: { code: 'PAYMENT_UNDER_REVIEW', message: 'Part of this payment has arrived, so the card will not be charged' },
  });
  return true;
}

async function removeJob(jobId: string): Promise<boolean> {
  if (!BillingsQueue) return false;
  const job = await BillingsQueue.getJob(jobId);
  if (!job) return false;
  try {
    await job.remove();
    return true;
  } catch {
    // Already running or finished; the state machine makes a late run a no-op.
    return false;
  }
}

recoveryRouter.get('/:id', async (req: Request, res: Response) => {
  try {
    const sub = await loadOwned(req, res);
    if (!sub) return;
    const invoice = await currentInvoice(sub);
    const [customer] = await db.select().from(CustomersTable).where(eq(CustomersTable.id, sub.customer_id)).limit(1);
    const [plan] = await db.select().from(PlansTable).where(eq(PlansTable.id, sub.plan_id)).limit(1);
    const [merchant] = await db.select().from(MerchantsTable).where(eq(MerchantsTable.id, sub.merchant_id)).limit(1);
    const promise = readPromise(sub.metadata);

    res.json({
      subscription_id: sub.id,
      invoice_id: invoice?.id ?? null,
      state: sub.state,
      awaiting_payment: ['retrying', 'va_fallback', 'ussd_fallback', 'whatsapp_fallback', 'past_due'].includes(sub.state),
      customer_first_name: (customer?.name ?? '').split(' ')[0] || null,
      customer_phone: customer?.phone ?? null,
      merchant_name: merchant?.name ?? null,
      plan_name: plan?.name ?? null,
      // After payment this stays the invoice amount, so a caller can say what was paid.
      amount_due_naira: invoice ? koboToNaira(invoice.status === 'paid' ? Number(invoice.amount) : amountDue(invoice)) : null,
      failure_reason: sub.last_failure_reason,
      promise_to_pay_date: promise?.date ?? null,
      transfer_account:
        sub.state === 'va_fallback' && sub.va_id
          ? { account_number: sub.va_id, expires_at: sub.va_expires_at?.toISOString() ?? null }
          : null,
    });
  } catch (err) {
    logger.error('recovery summary error', err as Error);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to load recovery summary' } });
  }
});

recoveryRouter.post('/:id/promise-to-pay', async (req: Request, res: Response) => {
  try {
    const sub = await loadOwned(req, res);
    if (!sub) return;
    if (sub.state === 'active') {
      res.status(409).json({ error: { code: 'ALREADY_PAID', message: 'This cycle is already paid' } });
      return;
    }
    if (sub.state !== 'retrying') {
      res.status(409).json({
        error: { code: 'INVALID_STATE', message: `A card retry can't be scheduled from ${sub.state}` },
      });
      return;
    }
    const invoice = await currentInvoice(sub);
    if (!invoice) {
      res.status(409).json({ error: { code: 'NO_OPEN_INVOICE', message: 'No open invoice for this subscription' } });
      return;
    }
    if (refuseIfUnderReview(invoice, res)) return;
    const date = String(req.body?.date ?? '');
    const check = checkPromiseDate(date, new Date());
    if (!check.ok) {
      res.status(400).json({ error: { code: 'INVALID_DATE', message: check.reason } });
      return;
    }
    if (!BillingsQueue) {
      res.status(503).json({ error: { code: 'QUEUE_UNAVAILABLE', message: 'Retry queue is not available' } });
      return;
    }

    // The promise replaces the cascade's next automatic retry and any earlier promise.
    await removeJob(retryJobId(sub.id, invoice.id, sub.retry_count));
    const jobId = promiseJobId(sub.id, invoice.id);
    await removeJob(jobId);
    await BillingsQueue.add(
      'cascade_retry',
      // No attempt number: the promise must still run if another retry comes first.
      { subscriptionId: sub.id, invoiceId: invoice.id, amount: Number(invoice.amount), merchantId: sub.merchant_id },
      { delay: Math.max(0, check.runAt.getTime() - Date.now()), jobId },
    );

    const metadata = { ...((sub.metadata as Record<string, unknown>) ?? {}) };
    metadata.promise_to_pay = { date, invoice_id: invoice.id, job_id: jobId, created_at: new Date().toISOString() };
    await db.update(SubscriptionsTable).set({ metadata }).where(eq(SubscriptionsTable.id, sub.id));

    res.json({ subscription_id: sub.id, scheduled_for: date, retry_at: check.runAt.toISOString() });
  } catch (err) {
    logger.error('promise-to-pay error', err as Error);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to schedule the retry' } });
  }
});

recoveryRouter.post('/:id/transfer-account', async (req: Request, res: Response) => {
  try {
    let sub = await loadOwned(req, res);
    if (!sub) return;
    if (sub.state === 'active') {
      res.status(409).json({ error: { code: 'ALREADY_PAID', message: 'This cycle is already paid' } });
      return;
    }
    const invoice = await currentInvoice(sub);
    if (!invoice) {
      res.status(409).json({ error: { code: 'NO_OPEN_INVOICE', message: 'No open invoice for this subscription' } });
      return;
    }
    const due = amountDue(invoice);
    if (due === 0 && refuseIfUnderReview(invoice, res)) return;

    if (sub.state === 'retrying') {
      const wrapper = new SubscriptionWrapper({ repo: new DrizzleSubscriptionRepository(db, sub.merchant_id) });
      await wrapper.processEvent({
        subscriptionId: sub.id,
        event: { type: 'TRANSFER_REQUESTED', actor: 'customer' },
        idempotencyKey: `recovery:transfer:${invoice.id}`,
      });
      // The card retry is no longer needed; the promise (if any) stays until the money lands.
      await removeJob(retryJobId(sub.id, invoice.id, sub.retry_count));
      [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub.id)).limit(1);
      if (!sub) throw new Error('subscription disappeared');
    }

    if (sub.state !== 'va_fallback') {
      res.status(409).json({
        error: { code: 'INVALID_STATE', message: `A transfer account can't be opened from ${sub.state}` },
      });
      return;
    }

    if (!sub.va_id) {
      await createCascadeCoordinator(sub.merchant_id).initiateVAFallback(
        sub.id,
        invoice.id,
        due,
        sub.merchant_id,
      );
      [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, sub.id)).limit(1);
    }
    if (!sub?.va_id) {
      res.status(502).json({ error: { code: 'VA_UNAVAILABLE', message: 'Could not open a transfer account' } });
      return;
    }

    res.json({
      subscription_id: sub.id,
      account_number: sub.va_id,
      bank_name: 'Nomba',
      amount_naira: koboToNaira(due),
      expires_at: sub.va_expires_at?.toISOString() ?? null,
    });
  } catch (err) {
    logger.error('transfer-account error', err as Error);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to open a transfer account' } });
  }
});

recoveryRouter.post('/:id/retry-now', async (req: Request, res: Response) => {
  try {
    const sub = await loadOwned(req, res);
    if (!sub) return;
    if (sub.state === 'active') {
      res.json({ subscription_id: sub.id, outcome: 'already_paid' });
      return;
    }
    if (sub.state !== 'retrying') {
      res.status(409).json({
        error: { code: 'INVALID_STATE', message: `The card can't be retried from ${sub.state}` },
      });
      return;
    }
    const invoice = await currentInvoice(sub);
    const [method] = await db
      .select()
      .from(PaymentMethodsTable)
      .where(and(eq(PaymentMethodsTable.customer_id, sub.customer_id), eq(PaymentMethodsTable.is_default, true)))
      .limit(1);
    if (!invoice || !method) {
      res.status(409).json({ error: { code: 'NO_CARD', message: 'No open invoice or card on file' } });
      return;
    }
    if (refuseIfUnderReview(invoice, res)) return;

    await removeJob(retryJobId(sub.id, invoice.id, sub.retry_count));
    const result = await createCascadeCoordinator(sub.merchant_id).processRetry({
      subscriptionId: sub.id,
      invoiceId: invoice.id,
      amount: Number(invoice.amount),
      paymentMethodToken: method.nomba_token,
      retryCount: sub.retry_count,
    });

    // This request never reached the card, so it must not say the card was declined.
    if (result.status === 'already_processing' && result.state !== 'active') {
      res.status(409).json({
        error: result.state === 'charging'
          ? { code: 'CHARGE_IN_PROGRESS', message: 'Another charge for this cycle is in progress, so the card was not charged again' }
          : { code: 'NOT_CHARGED', message: 'This cycle is no longer waiting for a card payment, so the card was not charged' },
      });
      return;
    }

    res.json({
      subscription_id: sub.id,
      outcome: result.status === 'paid' ? 'paid' : result.state === 'active' ? 'already_paid' : 'declined',
      state: result.state,
    });
  } catch (err) {
    logger.error('retry-now error', err as Error);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to retry the card' } });
  }
});

/**
 * Ends the chase for the current cycle: voids the open invoice and removes any
 * scheduled card retry or payday promise, so nothing charges the customer later.
 */
async function stopChasing(sub: Sub, invoice: Awaited<ReturnType<typeof currentInvoice>>) {
  if (invoice && invoice.status !== 'paid') {
    await db.update(InvoicesTable).set({ status: 'void' }).where(eq(InvoicesTable.id, invoice.id));
    await removeJob(retryJobId(sub.id, invoice.id, sub.retry_count));
    await removeJob(promiseJobId(sub.id, invoice.id));
  }
}

function endAction(type: 'SKIP_CYCLE_REQUESTED' | 'CANCEL_REQUESTED') {
  return async (req: Request, res: Response) => {
    try {
      const sub = await loadOwned(req, res);
      if (!sub) return;
      if (req.body?.customer_confirmed !== true) {
        res.status(400).json({ error: { code: 'CONFIRMATION_REQUIRED', message: 'customer_confirmed must be true' } });
        return;
      }
      const target = type === 'SKIP_CYCLE_REQUESTED' ? 'paused' : 'cancelled';
      if (sub.state === target) {
        res.json({ subscription_id: sub.id, state: sub.state });
        return;
      }
      const invoice = await currentInvoice(sub);
      const wrapper = new SubscriptionWrapper({ repo: new DrizzleSubscriptionRepository(db, sub.merchant_id) });
      const result = await wrapper.processEvent({
        subscriptionId: sub.id,
        event: { type, actor: 'customer', ...(type === 'CANCEL_REQUESTED' ? { reason: String(req.body?.reason ?? 'customer request') } : {}) },
        idempotencyKey: `recovery:${target}:${sub.id}:${invoice?.id ?? 'none'}`,
      });
      if (result.state !== target) {
        res.status(409).json({ error: { code: 'INVALID_STATE', message: `Can't ${target === 'paused' ? 'pause' : 'cancel'} from ${sub.state}` } });
        return;
      }
      await stopChasing(sub, invoice);
      await db
        .update(SubscriptionsTable)
        .set({
          metadata: withoutPromise(sub.metadata),
          ...(target === 'paused' ? { paused_at: new Date() } : { cancelled_at: new Date() }),
        })
        .where(eq(SubscriptionsTable.id, sub.id));
      res.json({ subscription_id: sub.id, state: result.state });
    } catch (err) {
      logger.error(`recovery ${type} error`, err as Error);
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Failed to update the subscription' } });
    }
  };
}

recoveryRouter.post('/:id/pause', endAction('SKIP_CYCLE_REQUESTED'));
recoveryRouter.post('/:id/cancel', endAction('CANCEL_REQUESTED'));
