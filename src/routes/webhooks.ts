import { Router, type Request, type Response } from 'express';
import { db } from '../db/client.js';
import { InvoicesTable } from '../schema/invoices.schema.js';
import { SubscriptionsTable } from '../schema/subscriptions.schema.js';
import { ProcessedEventsTable } from '../schema/processed_events.schema.js';
import { DrizzleSubscriptionRepository } from '../db/drizzle-repository.js';
import { SubscriptionWrapper } from '../wrapper/subscription-wrapper.js';
import { eq } from 'drizzle-orm';
import { emitWebhooks } from '../webhooks/emitter.js';
import { verifyNombaSignature } from '../webhooks/nomba-signature.js';
import { GlobalLogger } from '../utils/logger.js';
import { createCascadeCoordinator, getOrchestrator } from '../rails/billing-handler-dependencies.js';
import { BillingsQueue } from '../queues/billings.queue.js';
import { retryJobId } from '../rails/cascade-coordinator.js';
import { readPromise, withoutPromise } from '../recovery/promise-to-pay.js';

export const webhooksRouter = Router();
const logger = new GlobalLogger('WebhookHandler');

/** Only local development and tests may accept events without a configured secret. */
const allowsUnsigned = () => ['development', 'test'].includes(process.env.NODE_ENV ?? '');

webhooksRouter.post('/nomba', async (req: Request, res: Response) => {
  try {
    const secret = process.env.NOMBA_WEBHOOK_SECRET;
    if (secret) {
      if (!verifyNombaSignature(req.body, req.get('nomba-signature'), req.get('nomba-timestamp'), secret)) {
        logger.warn('Rejected a Nomba webhook with a missing or invalid signature');
        res.status(401).json({ error: { code: 'INVALID_SIGNATURE', message: 'Bad signature' } });
        return;
      }
    } else if (allowsUnsigned()) {
      logger.warn('No NOMBA_WEBHOOK_SECRET set — accepting an unverified webhook in development');
    } else {
      logger.error('NOMBA_WEBHOOK_SECRET is not set — refusing Nomba webhook', new Error('missing NOMBA_WEBHOOK_SECRET'));
      res.status(503).json({ error: { code: 'NOT_CONFIGURED', message: 'Webhook verification is not configured' } });
      return;
    }

    const { event_type, requestId, data: eventData } = req.body as {
      event_type: string;
      requestId: string;
      data: Record<string, unknown>;
    };

    if (!event_type || !requestId) {
      res.status(400).json({
        error: { code: 'INVALID_REQUEST', message: 'Missing event_type or requestId' },
      });
      return;
    }

    // Idempotency: skip if already processed
    const [existing] = await db
      .select()
      .from(ProcessedEventsTable)
      .where(eq(ProcessedEventsTable.idempotency_key, `nomba:${requestId}`))
      .limit(1);

    if (existing) {
      logger.info('Duplicate Nomba webhook, skipping', { event_type, requestId });
      res.status(200).json({ status: 'ok', deduplicated: true });
      return;
    }

    logger.info('Processing Nomba webhook', { event_type, requestId });

    switch (event_type) {
      case 'payment_success': {
        // Route to VA handler if this is a virtual account transfer
        const txnData = (eventData.transaction ?? {}) as Record<string, unknown>;
        if (txnData.type === 'vact_transfer' || txnData.aliasAccountReference) {
          await handleVAFunded(eventData, requestId);
        } else {
          await handlePaymentSuccess(eventData, requestId);
        }
        break;
      }
      case 'virtual_account.funded': {
        await handleVAFunded(eventData, requestId);
        break;
      }
      case 'transfer.success': {
        logger.info('Transfer succeeded', { requestId, data: eventData });
        break;
      }
      case 'transfer.failed': {
        logger.warn('Transfer failed', { requestId, data: eventData });
        break;
      }
      default: {
        logger.info('Unhandled event type', { event_type, requestId });
      }
    }

    res.status(200).json({ status: 'ok' });
  } catch (err) {
    logger.error('Webhook processing error', err as Error);
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Webhook processing failed' } });
  }
});

async function handlePaymentSuccess(
  eventData: Record<string, unknown>,
  requestId: string,
) {
  const merchant = (eventData.merchant ?? eventData) as Record<string, unknown>;
  const merchantTxRef = (merchant.merchantTxRef ?? merchant.orderReference ?? '') as string;

  if (!merchantTxRef) {
    logger.warn('payment_success without merchantTxRef', { requestId });
    return;
  }

  // Try to find invoice by merchantTxRef
  const invoices = await db
    .select()
    .from(InvoicesTable)
    .where(eq(InvoicesTable.id, merchantTxRef))
    .limit(1);

  let subscription;
  let invoice;
  
  if (invoices.length > 0) {
    invoice = invoices[0];
    const [sub] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, invoice.subscription_id))
      .limit(1);
    subscription = sub;
  }
  
  // If no invoice found, try looking up subscription directly by merchantTxRef
  if (!subscription) {
    const [sub] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, merchantTxRef))
      .limit(1);
    subscription = sub;
  }

  if (!subscription) {
    logger.warn('payment_success: no matching invoice or subscription', { merchantTxRef });
    return;
  }

  const repo = new DrizzleSubscriptionRepository(db, subscription.merchant_id);
  const wrapper = new SubscriptionWrapper({ repo });

  const merchantData = (eventData.merchant ?? {}) as Record<string, unknown>;
  const amount = Number(merchantData.amount ?? eventData.amount ?? invoice?.amount ?? 990000);
  const transaction = (eventData.transaction ?? {}) as Record<string, unknown>;
  const txStatus = (transaction.status ?? 'SUCCESS') as string;

  if (txStatus !== 'SUCCESS' && txStatus !== 'success') {
    // Card charge failed — transition to charging first, then fire CHARGE_FAILED
    const responseCode = (transaction.responseCode ?? transaction.code ?? '') as string;
    const message = (transaction.message ?? transaction.responseMessage ?? 'Payment failed') as string;
    const retryable = ['insufficient_funds', 'network_error', 'limit_exceeded', '51', '52', '54', '61', '91'].includes(responseCode);

    // Ensure we have an invoice — FK on current_invoice_id requires it
    if (!invoice) {
      const amount = Number(eventData.amount ?? 0);
      const [newInvoice] = await db.insert(InvoicesTable).values({
        merchant_id: subscription.merchant_id,
        subscription_id: subscription.id,
        amount: String(amount || 0),
        currency: 'NGN',
        status: 'open',
        due_date: new Date(),
      }).returning();
      invoice = newInvoice;
    }

    // Step 1: Move subscription to charging state (if not already there)
    if (subscription.state === 'active') {
      await wrapper.processEvent({
        subscriptionId: subscription.id,
        event: { type: 'CYCLE_BOUNDARY_REACHED', invoiceId: invoice.id },
        idempotencyKey: `webhook:cycle:${requestId}`,
      }).catch(err => logger.warn('Failed to transition to charging', err as Error));
    }

    // Step 2: Fire CHARGE_FAILED to trigger cascade
    const failResult = await wrapper.processEvent({
      subscriptionId: subscription.id,
      event: {
        type: 'CHARGE_FAILED',
        reason: message,
        retryable,
      },
      idempotencyKey: `webhook:payment_failed:${requestId}`,
    }).catch(err => {
      logger.error('Failed to process charge failure', err as Error);
      return null;
    });

    if (failResult && !failResult.cached) {
      logger.info('Charge failed via webhook, cascade initiated', {
        subscriptionId: subscription.id,
        reason: message,
        retryable,
        newState: failResult.state,
      });

      if (failResult.state === 'va_fallback') {
        try {
          // Direct Nomba VA creation (bypasses orchestrator which has a parsing issue)
          const url = `${process.env.NOMBA_BASE_URL || 'https://api.nomba.com'}/v1/accounts/virtual/${process.env.NOMBA_SUB_ACCOUNT_ID || ''}`;
          const authResp = await fetch(`${process.env.NOMBA_BASE_URL || 'https://api.nomba.com'}/v1/auth/token/issue`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', accountId: process.env.NOMBA_ACCOUNT_ID || 'f666ef9b-888e-4799-85ce-acb505b28023' },
            body: JSON.stringify({ grant_type: 'client_credentials', client_id: process.env.NOMBA_CLIENT_ID, client_secret: process.env.NOMBA_CLIENT_SECRET }),
          });
          const authData = await authResp.json();
          const token = (authData as any).data?.access_token;

          if (token) {
            const invoiceId = invoice?.id ?? failResult.context?.currentInvoiceId ?? '';
            const vaResp = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, accountId: process.env.NOMBA_ACCOUNT_ID || '' },
              body: JSON.stringify({ accountName: 'Subscriber', accountRef: invoiceId, amount: 990000, expiryDate: new Date(Date.now() + 7*86400000).toISOString().split('T')[0] }),
            });
            const vaData = await vaResp.json();
            const accountNumber = (vaData as any)?.data?.bankAccountNumber;
            if (accountNumber) {
              await wrapper.processEvent({
                subscriptionId: subscription.id,
                event: { type: 'VA_CREATED', vaId: accountNumber, expiresAt: new Date(Date.now() + 7*86400000).toISOString() },
                idempotencyKey: `webhook:direct_va:${invoiceId}`,
              });
              logger.info('VA created via direct Nomba call', { subscriptionId: subscription.id, accountNumber });
            }
          }
        } catch (vaErr) {
          logger.warn('Direct VA creation failed', vaErr as Error);
        }
      }
    }
    await recordProcessed(requestId, subscription);
    return;
  }

  // Advance state machine: charge succeeded. The confirmation can arrive after the
  // cascade has moved on, so it settles any state that is still owed money, but only
  // if it pays the current invoice: an older payment must not clear this cycle.
  let newState: string = subscription.state;
  if (subscription.state === 'charging' || (invoice && invoice.id === subscription.current_invoice_id)) {
    const result = await wrapper.processEvent({
      subscriptionId: subscription.id,
      event: {
        type: 'CHARGE_SUCCEEDED',
        chargeId: requestId,
      },
      idempotencyKey: `webhook:payment_success:${requestId}`,
    });
    newState = result.state;
    if (invoice && newState === 'active') await cancelPendingRetries(subscription, invoice.id);
  }
  if (newState !== 'active') {
    logger.warn('Card payment did not settle the subscription; needs manual reconciliation', {
      subscriptionId: subscription.id,
      invoiceId: invoice?.id,
      state: newState,
    });
  }

  // Mark invoice as paid if it exists
  if (invoice) {
    await db
      .update(InvoicesTable)
      .set({
        status: 'paid',
        amount_paid: String(amount),
        paid_at: new Date(),
      })
      .where(eq(InvoicesTable.id, invoice.id));
  }

  if (!(await recordProcessed(requestId, subscription))) return;

  // Emit outbound webhooks
  await emitWebhooks({
    event: 'charge.succeeded',
    data: {
      subscription_id: subscription.id,
      invoice_id: invoice?.id ?? subscription?.id ?? '',
      amount,
      charge_id: requestId,
    },
    merchant_id: subscription.merchant_id,
  });

  logger.info('payment_success processed', {
    subscriptionId: subscription.id,
    newState,
  });
}

async function handleVAFunded(
  eventData: Record<string, unknown>,
  requestId: string,
) {
  const transaction = (eventData.transaction ?? {}) as Record<string, unknown>;
  const accountRef = ((eventData.accountRef ?? transaction.aliasAccountReference ?? '') as string).trim();

  if (!accountRef) {
    logger.warn('virtual_account.funded without accountRef', { requestId });
    return;
  }

  // Find invoice by accountRef (our VA reference = invoice ID)
  const invoices = await db
    .select()
    .from(InvoicesTable)
    .where(eq(InvoicesTable.id, accountRef))
    .limit(1);

  if (invoices.length === 0) {
    logger.warn('virtual_account.funded: no matching invoice', { accountRef });
    return;
  }

  const invoice = invoices[0];
    if (!invoice) return;

  const [subscription] = await db
    .select()
    .from(SubscriptionsTable)
    .where(eq(SubscriptionsTable.id, invoice.subscription_id))
    .limit(1);

  if (!subscription) return;

  // A second transfer for a cycle that is already paid must not re-run recovery
  // or announce a second payment. (Refunding the overpayment is a manual step.)
  if (invoice.status === 'paid') {
    logger.warn('virtual_account.funded for an already-paid invoice', {
      invoiceId: invoice.id,
      requestId,
    });
    // Not recorded: this may be a second copy of the event that is settling the
    // invoice right now, and that copy still has to record it and tell the merchant.
    return;
  }

  const repo = new DrizzleSubscriptionRepository(db, subscription.merchant_id);
  const wrapper = new SubscriptionWrapper({ repo });

  const amountReceived = Number(eventData.amountReceived ?? eventData.amount ?? invoice.amount);
  const amountExpected = Number(eventData.amountExpected ?? invoice.amount);

  // Handle under/over payment
  if (amountReceived < amountExpected) {
    logger.warn('VA short-payment detected', {
      accountRef,
      amountReceived,
      amountExpected,
    });
  }

  // Advance state machine: VA credited
  const result = await wrapper.processEvent({
    subscriptionId: subscription.id,
    event: {
      type: 'VA_CREDITED',
      amount: amountReceived,
    },
    idempotencyKey: `webhook:va_funded:${requestId}`,
  });

  // Only a credit that recovers the subscription settles the invoice. A credit
  // that arrives in any other state (for example before a transfer account was
  // opened) is left for a person to reconcile, rather than marking the cycle paid
  // while the subscription is still being chased.
  if (result.state !== 'active') {
    logger.warn('VA credit did not recover the subscription; left for manual reconciliation', {
      subscriptionId: subscription.id,
      invoiceId: invoice.id,
      state: result.state,
      amountReceived,
    });
    await recordProcessed(requestId, subscription);
    return;
  }

  const recoveryFee = Math.round(amountReceived * 0.05); // 5% of recovered amount
  const currentMetadata = (invoice.metadata ?? {}) as Record<string, unknown>;

  await db
    .update(InvoicesTable)
    .set({
      status: 'paid',
      amount_paid: String(amountReceived),
      paid_at: new Date(),
      metadata: { ...currentMetadata, recovery_fee: recoveryFee },
    })
    .where(eq(InvoicesTable.id, invoice.id));

  const firstCopy = await recordProcessed(requestId, subscription);

  const cancelledRetryDate = await cancelPendingRetries(subscription, invoice.id);

  if (!firstCopy) return;
  await emitWebhooks({
    event: 'va.credited',
    data: {
      subscription_id: subscription.id,
      invoice_id: invoice?.id ?? subscription?.id ?? '',
      amount_received: amountReceived,
      amount_expected: amountExpected,
      recovery_fee: recoveryFee,
      cancelled_retry_date: cancelledRetryDate,
    },
    merchant_id: subscription.merchant_id,
  });

  logger.info('virtual_account.funded processed', {
    subscriptionId: subscription.id,
    newState: result.state,
  });
}

/**
 * The money is in, so remove the card retries still queued for this invoice: the
 * cascade's own, and one the customer promised for payday. Returns the promised
 * date if there was one. A retry that is already running is stopped by the state
 * machine instead.
 */
async function cancelPendingRetries(
  subscription: typeof SubscriptionsTable.$inferSelect,
  invoiceId: string,
): Promise<string | null> {
  const removeJob = async (jobId: string) => {
    const job = BillingsQueue ? await BillingsQueue.getJob(jobId) : undefined;
    await job?.remove().catch(() => undefined);
  };
  await removeJob(retryJobId(subscription.id, invoiceId, subscription.retry_count));

  const promise = readPromise(subscription.metadata);
  if (!promise || promise.invoice_id !== invoiceId) return null;
  await removeJob(promise.job_id);
  await db
    .update(SubscriptionsTable)
    .set({ metadata: withoutPromise(subscription.metadata) })
    .where(eq(SubscriptionsTable.id, subscription.id));
  return promise.date;
}

/**
 * Remember a handled event so a repeat is skipped. Returns false if another
 * copy of the same event got here first, in which case the merchant has
 * already been told. Events that match no subscription change nothing, so
 * there is nothing to remember.
 */
async function recordProcessed(
  requestId: string,
  subscription: Pick<typeof SubscriptionsTable.$inferSelect, 'id' | 'merchant_id' | 'state'>,
): Promise<boolean> {
  const recorded = await db
    .insert(ProcessedEventsTable)
    .values({
      merchant_id: subscription.merchant_id,
      subscription_id: subscription.id,
      idempotency_key: `nomba:${requestId}`,
      cached_state: subscription.state,
      cached_context: { eventType: 'webhook', requestId },
    })
    .onConflictDoNothing()
    .returning({ id: ProcessedEventsTable.id });
  return recorded.length > 0;
}
