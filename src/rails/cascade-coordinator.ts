//
// Cascade Coordinator — drives the multi-rail dunning cascade.
//
// When a card charge fails, this coordinator advances the subscription
// through retry → VA fallback → WhatsApp fallback → past_due.
// Each cascade step is driven via BullMQ delayed jobs for proper timing.
//

import { BillingHandler, chargeKey, type BillingResult } from './billing-handler.js';
import { cardReference } from './nomba-format.js';
import { RailOrchestrator } from './orchestrator.js';
import { SubscriptionWrapper } from '../wrapper/subscription-wrapper.js';
import { BillingsQueue } from '../queues/billings.queue.js';
import { GlobalLogger } from '../utils/logger.js';
import { nextRetryAt } from './retry-timing.js';
import type { DunningPolicy, SubscriptionContext } from '../state-machines/subscription.js';
import { db } from '../db/client.js';
import { SubscriptionsTable } from '../schema/subscriptions.schema.js';
import { InvoicesTable } from '../schema/invoices.schema.js';
import { ProcessedEventsTable } from '../schema/processed_events.schema.js';
import { DrizzleSubscriptionRepository } from '../db/drizzle-repository.js';
import { and, eq } from 'drizzle-orm';
import { emitWebhooks } from '../webhooks/emitter.js';
import { amountDue, isUnderReview, markPaidByCard } from '../invoices/receipts.js';
import { retryKey } from '../subscriptions/renewal-key.js';
import { readPromise } from '../recovery/promise-to-pay.js';

/** States in which the customer still owes money for the current cycle. */
const AWAITING_PAYMENT_STATES = new Set([
  'retrying',
  'va_fallback',
  'ussd_fallback',
  'whatsapp_fallback',
  'past_due',
]);

export function isAwaitingPayment(state: string): boolean {
  return AWAITING_PAYMENT_STATES.has(state);
}

/** BullMQ job id for a cascade retry, so a pending retry can be found and removed. */
export function retryJobId(subscriptionId: string, invoiceId: string, retryCount: number): string {
  return `retry-${subscriptionId}-${invoiceId}-${retryCount}`;
}

export interface CascadeCoordinatorDeps {
  billingHandler: BillingHandler;
  orchestrator: RailOrchestrator;
  logger?: GlobalLogger;
}

export class CascadeCoordinator {
  private readonly billingHandler: BillingHandler;
  private readonly orchestrator: RailOrchestrator;
  private readonly logger: GlobalLogger;

  constructor(deps: CascadeCoordinatorDeps) {
    this.billingHandler = deps.billingHandler;
    this.orchestrator = deps.orchestrator;
    this.logger = deps.logger ?? new GlobalLogger('CascadeCoordinator');
  }

  /**
   * Handles a retry attempt. Same charge flow but triggered by RETRY_DUE.
   */
  async processRetry(input: {
    subscriptionId: string;
    invoiceId: string;
    amount: number;
    paymentMethodToken: string;
    /** Which attempt this is. Left out, it is whichever attempt is next. */
    retryCount?: number;
  }): Promise<Pick<BillingResult, 'status' | 'state'>> {
    const [due] = await db
      .select({ subscription: SubscriptionsTable, invoice: InvoicesTable })
      .from(SubscriptionsTable)
      .innerJoin(InvoicesTable, eq(InvoicesTable.id, SubscriptionsTable.current_invoice_id))
      .where(eq(SubscriptionsTable.id, input.subscriptionId))
      .limit(1);
    // Never charge for a cycle that is over, or one the customer has already paid towards.
    if (!due || due.invoice.id !== input.invoiceId || due.invoice.status === 'paid' || isUnderReview(due.invoice)) {
      this.logger.warn('Retry skipped; the invoice is not waiting for a card payment', {
        subscriptionId: input.subscriptionId,
        invoiceId: input.invoiceId,
        state: due?.subscription.state,
      });
      return { status: 'already_processing', state: due?.subscription.state ?? 'not_found' };
    }
    const { subscription } = due;
    const attempt = input.retryCount ?? subscription.retry_count;

    // This attempt was already declined, and BullMQ is running its job again because
    // the worker stopped. Make sure the next one was queued. The job id allows only
    // one, and a payday promise replaces it.
    if (subscription.state === 'retrying' && attempt < subscription.retry_count) {
      if (!readPromise(subscription.metadata)) {
        await this.scheduleRetry(
          subscription.id, input.invoiceId, input.amount, subscription.retry_count,
          subscription.policy as DunningPolicy, subscription.merchant_id,
        );
      }
      return { status: 'already_processing', state: subscription.state };
    }

    const result = await this.billingHandler.retry({
      subscriptionId: input.subscriptionId,
      invoiceId: input.invoiceId,
      amount: input.amount,
      paymentMethodToken: input.paymentMethodToken,
      idempotencyKey: retryKey(input.subscriptionId, input.invoiceId, attempt),
    });

    // Only a real decline advances the cascade. A retry that fires after the
    // customer moved to another rail (for example a payday retry while they are
    // paying by transfer) is ignored by the state machine and must not open a
    // second account or send a failure email.
    if (result.status === 'paid') {
      await markPaidByCard(input.invoiceId, input.amount);
    } else if (result.status === 'failed' && !result.alreadyHandled) {
      await this.handleFailedCharge(input.subscriptionId, input.invoiceId, input.amount, result.context);
    } else if (result.status === 'already_processing') {
      this.logger.info('Retry skipped; subscription is not waiting for a card retry', {
        subscriptionId: input.subscriptionId,
        state: result.state,
      });
    }

    return result;
  }

  /**
   * Nomba's webhook says a charge was declined. Usually the charge already told us;
   * this matters when the answer was lost and the subscription is still charging.
   */
  async handleDeclineEvent(input: {
    subscriptionId: string;
    invoice: typeof InvoicesTable.$inferSelect;
    /** Nomba's reference for the charge, as we sent it. */
    reference: string;
    reason: string;
    retryable: boolean;
  }): Promise<void> {
    const { subscriptionId, invoice, reference, reason, retryable } = input;
    // Only charges we started have an attempt key, so nothing else can match.
    const started = await db
      .select({ key: ProcessedEventsTable.idempotency_key })
      .from(ProcessedEventsTable)
      .where(and(eq(ProcessedEventsTable.subscription_id, subscriptionId), eq(ProcessedEventsTable.cached_state, 'charging')));
    const attemptKey = started
      .map(({ key }) => key.replace(/:(cycle|retry)$/, ''))
      .find((key) => cardReference(invoice.id, chargeKey(key)) === reference);
    if (!attemptKey) {
      this.logger.warn('Decline reported for a charge we did not start', { subscriptionId, invoiceId: invoice.id });
      return;
    }

    const result = await this.billingHandler.recordDecline({ subscriptionId, idempotencyKey: attemptKey, reason, retryable });
    if (result.alreadyHandled) return;
    await this.handleFailedCharge(subscriptionId, invoice.id, Number(invoice.amount), result.context);
  }

  /**
   * After a charge failure, decide: retry, VA fallback, or WhatsApp fallback.
   */
  private async handleFailedCharge(
    subscriptionId: string,
    invoiceId: string,
    amount: number,
    context: SubscriptionContext,
  ) {
    const policy = context.policy as DunningPolicy;

    // Reload subscription to get current state after state machine transition
    const [sub] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, subscriptionId))
      .limit(1);

    if (!sub) return;

    // A stale retry can fire after the customer has already paid (for example by
    // bank transfer). RETRY_DUE is a no-op then, and there is nothing to chase,
    // so don't tell a paid customer their payment failed.
    if (!isAwaitingPayment(sub.state)) {
      this.logger.info('Charge not attempted; subscription no longer awaiting payment', {
        subscriptionId,
        state: sub.state,
      });
      return;
    }

    const [invoice] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, invoiceId)).limit(1);
    if (isUnderReview(invoice)) {
      this.logger.warn('Charge declined, but part of the money has arrived; left for a person to review', {
        subscriptionId,
        invoiceId,
      });
      return;
    }

    if (sub.state === 'retrying') {
      await this.scheduleRetry(subscriptionId, invoiceId, amount, sub.retry_count, policy, sub.merchant_id);
      await emitWebhooks({
        event: 'cascade.retrying',
        data: { subscriptionId, invoiceId, retryCount: sub.retry_count },
        merchant_id: sub.merchant_id,
      });
    } else if (sub.state === 'va_fallback') {
      const announced = await this.initiateVAFallback(subscriptionId, invoiceId, amount, sub.merchant_id);
      if (!announced) {
        await emitWebhooks({
          event: 'cascade.va_fallback',
          data: { subscriptionId, invoiceId },
          merchant_id: sub.merchant_id,
        });
      }
    } else if (sub.state === 'whatsapp_fallback') {
      await this.initiateWhatsAppFallback(subscriptionId, invoiceId);
      await emitWebhooks({
        event: 'cascade.whatsapp_fallback',
        data: { subscriptionId, invoiceId },
        merchant_id: sub.merchant_id,
      });
    }

    await emitWebhooks({
      event: 'payment.failed',
      data: {
        subscription_id: subscriptionId,
        invoice_id: invoiceId,
        state: sub.state,
        amount_due: invoice ? amountDue(invoice) : amount,
        failure_reason: sub.last_failure_reason,
      },
      merchant_id: sub.merchant_id,
    });
    await this.orchestrator.sendPaymentFailedEmail({
      customerId: sub.customer_id,
      merchantId: sub.merchant_id,
      invoiceId,
      amount: invoice ? amountDue(invoice) : amount,
    }).catch(err => this.logger.error('Failed to send payment failed email', err as Error, { subscriptionId }));
  }

  /**
   * Schedule a card retry via BullMQ with smart retry timing.
   */
  private async scheduleRetry(
    subscriptionId: string,
    invoiceId: string,
    amount: number,
    retryCount: number,
    policy: DunningPolicy,
    merchantId: string,
  ) {
    if (!BillingsQueue) {
      this.logger.warn('BullMQ not available, cannot schedule retry', { subscriptionId });
      return;
    }

    const retryAt = nextRetryAt({
      currentTime: new Date(),
      retryCount,
      policy,
      // Amounts are in kobo internally; the model weight is calibrated to naira.
      amountNaira: amount / 100,
    });

    const delayMs = Math.max(0, retryAt.getTime() - Date.now());

    await BillingsQueue.add(
      'cascade_retry',
      {
        subscriptionId,
        invoiceId,
        amount,
        merchantId,
        retryCount,
      },
      { delay: delayMs, jobId: retryJobId(subscriptionId, invoiceId, retryCount) },
    );

    this.logger.info('Cascade retry scheduled', {
      subscriptionId,
      retryCount,
      retryAt: retryAt.toISOString(),
      delayMs,
    });
  }

  /**
   * Transition to VA fallback: create a one-time Virtual Account.
   * Returns true if an account was opened and the merchant told about it.
   */
  async initiateVAFallback(
    subscriptionId: string,
    invoiceId: string,
    amount: number,
    merchantId: string,
  ) {
    console.log(`[CASCADE-COORDINATOR] initiateVAFallback called: sub=${subscriptionId} inv=${invoiceId} amount=${amount}`);
    this.logger.info('Initiating VA fallback', { subscriptionId, invoiceId });

    const repo = new DrizzleSubscriptionRepository(db, merchantId);
    const wrapper = new SubscriptionWrapper({ repo });

    // Load subscription to check current state
    const [sub] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, subscriptionId))
      .limit(1);

    if (!sub || sub.state !== 'va_fallback') {
      this.logger.warn('Subscription not in va_fallback state, skipping VA creation', {
        subscriptionId,
        state: sub?.state,
      });
      return false;
    }

    try {
      const va = await this.orchestrator.createVirtualAccount({
        context: {
          subscriptionId: sub.id,
          merchantId: sub.merchant_id,
          customerId: sub.customer_id,
          planId: sub.plan_id,
          policy: sub.policy as DunningPolicy,
          retryCount: sub.retry_count,
        },
        amount,
        invoiceId,
        expiresInDays: 7,
      });

      await wrapper.processEvent({
        subscriptionId,
        event: {
          type: 'VA_CREATED',
          vaId: va.accountNumber,
          expiresAt: va.expiresAt,
        },
        idempotencyKey: `cascade:va_created:${invoiceId}`,
      });

      if (BillingsQueue) {
        await BillingsQueue.add(
          'va_expiry_check',
          { subscriptionId, invoiceId, merchantId },
          { delay: 7 * 24 * 60 * 60 * 1000 },
        );
      }

      this.logger.info('VA created and cascade advanced', {
        subscriptionId,
        vaId: va.vaId,
        accountNumber: va.accountNumber,
      });

      await emitWebhooks({
        event: 'cascade.va_fallback',
        data: { subscriptionId, invoiceId, vaAccountNumber: va.accountNumber, bankName: 'Nomba', expiresAt: va.expiresAt },
        merchant_id: sub.merchant_id,
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error('VA creation failed', err as Error, { subscriptionId });
      console.error(`[CASCADE-COORDINATOR] VA creation failed for ${subscriptionId}: ${message}`, err);
      return false;
    }
  }

  /**
   * Should a recovery timer still act? Not if it was started for an earlier cycle,
   * and not once part of the money has arrived: a person decides what happens then.
   */
  private async isStillChasing(subscriptionId: string, invoiceId?: string): Promise<boolean> {
    const [row] = await db
      .select({ invoice: InvoicesTable })
      .from(SubscriptionsTable)
      .innerJoin(InvoicesTable, eq(InvoicesTable.id, SubscriptionsTable.current_invoice_id))
      .where(eq(SubscriptionsTable.id, subscriptionId))
      .limit(1);
    if (invoiceId && row?.invoice.id !== invoiceId) return false;
    if (!isUnderReview(row?.invoice)) return true;
    this.logger.warn('Invoice is part paid; recovery is paused for a person to review', { subscriptionId });
    return false;
  }

  /**
   * Handle VA expiry: advance to WhatsApp fallback.
   */
  async handleVAExpiry(subscriptionId: string, invoiceId: string, merchantId: string) {
    if (!(await this.isStillChasing(subscriptionId, invoiceId))) return;
    this.logger.info('VA expired, advancing to WhatsApp fallback', { subscriptionId });

    const repo = new DrizzleSubscriptionRepository(db, merchantId);
    const wrapper = new SubscriptionWrapper({ repo });

    try {
      let result = await wrapper.processEvent({
        subscriptionId,
        event: { type: 'VA_EXPIRED' },
        idempotencyKey: `cascade:va_expired:${invoiceId}`,
      });
      // Nomba can't send a USSD push, so there is no USSD payment to wait for.
      if (result.state === 'ussd_fallback') {
        result = await wrapper.processEvent({
          subscriptionId,
          event: { type: 'USSD_TIMEOUT' },
          idempotencyKey: `cascade:ussd_skipped:${invoiceId}`,
        });
      }

      // Not only when this run changed the state: an earlier one may have stopped
      // right after that. The next step knows whether it has already been done.
      if (result.state === 'whatsapp_fallback') {
        await this.initiateWhatsAppFallback(subscriptionId, invoiceId);
      }
    } catch (err) {
      this.logger.error('VA expiry handling failed', err as Error, { subscriptionId });
    }
  }

  /**
   * Transition to WhatsApp fallback: send recovery message.
   */
  async initiateWhatsAppFallback(subscriptionId: string, invoiceId: string) {
    this.logger.info('Initiating WhatsApp fallback', { subscriptionId, invoiceId });

    try {
      const [sub] = await db
        .select()
        .from(SubscriptionsTable)
        .where(eq(SubscriptionsTable.id, subscriptionId))
        .limit(1);

      if (!sub || sub.state !== 'whatsapp_fallback') return;

      // The timer is queued last, so if it exists this step has already finished.
      const graceJobId = `grace-${subscriptionId}-${invoiceId}`;
      if (await BillingsQueue?.getJob(graceJobId)) return;

      await this.orchestrator.sendWhatsAppRecovery({
        context: {
          subscriptionId: sub.id,
          merchantId: sub.merchant_id,
          customerId: sub.customer_id,
          planId: sub.plan_id,
          policy: sub.policy as DunningPolicy,
          retryCount: sub.retry_count,
        },
        invoiceId,
      }).catch((err) => this.logger.error('WhatsApp message failed', err as Error, { subscriptionId }));

      const graceHours = sub.policy?.graceHours ?? 72;
      if (BillingsQueue) {
        await BillingsQueue.add(
          'grace_expiry_check',
          { subscriptionId, merchantId: sub.merchant_id, invoiceId },
          { delay: graceHours * 60 * 60 * 1000, jobId: graceJobId },
        );
      }

      this.logger.info('WhatsApp recovery initiated + grace timer started', {
        subscriptionId,
        graceHours,
      });
    } catch (err) {
      this.logger.error('WhatsApp fallback failed', err as Error, { subscriptionId });
    }
  }

  /**
   * Handle grace expiry: advance to past_due.
   * Timers started before they carried an invoice id leave it out.
   */
  async handleGraceExpiry(subscriptionId: string, merchantId: string, invoiceId?: string) {
    if (!(await this.isStillChasing(subscriptionId, invoiceId))) return;
    this.logger.info('Grace period expired, advancing to past_due', { subscriptionId });

    const repo = new DrizzleSubscriptionRepository(db, merchantId);
    const wrapper = new SubscriptionWrapper({ repo });

    try {
      const result = await wrapper.processEvent({
        subscriptionId,
        event: { type: 'GRACE_EXPIRED' },
        idempotencyKey: `cascade:grace_expired:${invoiceId ?? `${subscriptionId}:${Date.now()}`}`,
      });
      // The customer may have paid in the meantime. Then there is nothing to ask for.
      if (!result.transitioned) return;

      this.logger.info('Subscription moved to past_due', { subscriptionId });

      await emitWebhooks({ event: 'cascade.past_due', data: { subscriptionId }, merchant_id: merchantId });

      // Send dunning reminder email
      const [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, subscriptionId)).limit(1);
      if (sub) {
        const [invoice] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, sub.current_invoice_id ?? '')).limit(1);
        await this.orchestrator.sendDunningReminder({
          customerId: sub.customer_id,
          merchantId,
          invoiceId: sub.current_invoice_id ?? '',
          amount: invoice ? amountDue(invoice) : 0,
          dayNumber: 3,
        }).catch(err => this.logger.error('Failed to send dunning email', err as Error, { subscriptionId }));
      }
    } catch (err) {
      this.logger.error('Grace expiry handling failed', err as Error, { subscriptionId });
    }
  }
}
