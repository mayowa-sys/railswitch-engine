import { Job, Worker } from "bullmq";
import { BillingHandler } from "../rails/billing-handler.js";
import { BillingsQueue } from "../queues/billings.queue.js";
import { GlobalLogger } from "../utils/logger.js";
import { db } from "../db/client.js";
import { SubscriptionsTable } from "../schema/subscriptions.schema.js";
import { lte, gte, or, sql, eq, and, gt, desc } from "drizzle-orm";
import { Plan, PlansTable } from "../schema/plans.schema.js";
import { PaymentMethodsTable } from "../schema/payment_methods.schema.js";
import { InvoicesTable } from "../schema/invoices.schema.js";
import { getNextBillingDate } from "../utils/interval_util.js";
import { createBillingHandler, createCascadeCoordinator } from "../rails/billing-handler-dependencies.js";
import { nextRetryAt } from "../rails/retry-timing.js";
import { retryJobId } from "../rails/cascade-coordinator.js";
import { amountDue, isUnderReview, markPaidByCard } from "../invoices/receipts.js";
import { emitWebhooks } from "../webhooks/emitter.js";
import type { DunningPolicy } from "../state-machines/subscription.js";
import { CreditsTable } from "../schema/credits.schema.js";
import { AuditLog } from "../schema/audit_log.schema.js";
import { ProcessedEventsTable } from "../schema/processed_events.schema.js";
import * as ProrationHelper from "../proration/proration-helper.js";
import { renewalKey } from "../subscriptions/renewal-key.js";

export interface ChargeSubscriptionData {
  subscriptionId: string;
  customerId: string;
  planId: string;
  idemKey: string;
  merchantId: string;
}

interface TrialConversionData {
  subscriptionId: string;
  customerId: string;
  planId: string;
  merchantId: string;
}

interface CascadeRetryData {
  subscriptionId: string;
  invoiceId: string;
  amount: number;
  merchantId: string;
  retryCount?: number;
}

interface VAExpiryData {
  subscriptionId: string;
  invoiceId: string;
  merchantId: string;
}

interface GraceExpiryData {
  subscriptionId: string;
  merchantId: string;
  invoiceId?: string;
}

type BillingJobData = ChargeSubscriptionData | TrialConversionData | CascadeRetryData | VAExpiryData | GraceExpiryData;

/** Nomba resends a webhook for about 42 minutes. After an hour, no answer is coming. */
const UNCONFIRMED_AFTER_MS = 60 * 60 * 1000;

export class BillingHelper {
  async getPendingSubscriptions() {
    return db
      .select()
      .from(SubscriptionsTable)
      .where(
        and(
          lte(SubscriptionsTable.next_billing_at, sql`now()`),
          eq(SubscriptionsTable.state, 'active'),
        ),
      );
  }

  async getEndingTrials() {
    return db
      .select()
      .from(SubscriptionsTable)
      .where(
        and(
          lte(SubscriptionsTable.trial_ends_at, sql`now()`),
          eq(SubscriptionsTable.state, "trialing"),
        ),
      );
  }

  async getPlanById(id: string) {
    const [plan] = await db
      .select()
      .from(PlansTable)
      .where(eq(PlansTable.id, id));
    if (!plan) throw new Error(`Plan not found ${id}`);
    return plan;
  }

  async getDefaultPaymentMethod(customerId: string) {
    const [defaultMethod] = await db
      .select()
      .from(PaymentMethodsTable)
      .where(
        and(
          eq(PaymentMethodsTable.customer_id, customerId),
          eq(PaymentMethodsTable.is_default, true),
        ),
      );
    return defaultMethod || null;
  }

  async getDefaultPaymentMethodBySubId(subscriptionId: string) {
    const [sub] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, subscriptionId))
      .limit(1);
    if (!sub) throw new Error(`Subscription ${subscriptionId} not found`);
    return this.getDefaultPaymentMethod(sub.customer_id);
  }

  static async updateSubscriptionNextBillingDate(
    subscriptionId: string,
    nextBillingDate: Date,
  ) {
    await db
      .update(SubscriptionsTable)
      .set({
        next_billing_at: nextBillingDate,
        retry_count: 0,
        current_period_start: new Date(),
        current_period_end: nextBillingDate,
      })
      .where(eq(SubscriptionsTable.id, subscriptionId));
  }

  async updateSubscriptionState(subscriptionId: string, state: string) {
    await db
      .update(SubscriptionsTable)
      .set({
        state: state as (typeof SubscriptionsTable.$inferSelect)["state"],
      })
      .where(eq(SubscriptionsTable.id, subscriptionId));
  }
}

function buildChargeData(
  sub: typeof SubscriptionsTable.$inferSelect,
  dueAt: Date,
): ChargeSubscriptionData {
  return {
    subscriptionId: sub.id,
    customerId: sub.customer_id,
    planId: sub.plan_id,
    idemKey: renewalKey(sub.id, dueAt),
    merchantId: sub.merchant_id,
  };
}

function buildTrialData(
  sub: typeof SubscriptionsTable.$inferSelect,
): TrialConversionData {
  return {
    subscriptionId: sub.id,
    customerId: sub.customer_id,
    planId: sub.plan_id,
    merchantId: sub.merchant_id,
  };
}

function isChargeData(data: BillingJobData): data is ChargeSubscriptionData {
  return "idemKey" in data;
}

export class BillingService {
  constructor(
    private billingHelper: BillingHelper,
    private logger: GlobalLogger,
  ) {}

  async pollForPendingSubscriptions() {
    this.logger.info("Polling for due subscriptions...");
    const subscriptions = await this.billingHelper.getPendingSubscriptions();

    const jobs = await Promise.allSettled(
      subscriptions.map((sub) =>
        // The query only returns rows whose next_billing_at has passed.
        BillingsQueue!.add("charge", buildChargeData(sub, sub.next_billing_at!), { delay: 2000 }),
      ),
    );

    jobs.forEach((result, index) => {
      if (result.status === "rejected") {
        this.logger.error(
          `Failed to queue subscription ${subscriptions[index].id}`,
        );
      }
    });
  }

  async pollForEndingTrials() {
    this.logger.info("Polling for ending trials...");
    const trials = await this.billingHelper.getEndingTrials();

    const jobs = await Promise.allSettled(
      trials.map((sub) =>
        BillingsQueue!.add("trial_conversion", buildTrialData(sub), {
          delay: 1000,
        }),
      ),
    );

    jobs.forEach((result, index) => {
      if (result.status === "rejected") {
        this.logger.error(
          `Failed to queue trial conversion ${trials[index].id}`,
        );
      }
    });
  }

  /**
   * A charge whose answer was lost (the worker stopped, or Nomba timed out) leaves
   * the subscription in `charging`. The customer may have paid, so it is never
   * charged again automatically: the merchant is told, once, to check with Nomba.
   */
  async reportUnconfirmedCharges() {
    const charging = await db
      .selectDistinctOn([SubscriptionsTable.id], {
        id: SubscriptionsTable.id,
        merchantId: SubscriptionsTable.merchant_id,
        invoice: InvoicesTable,
        attemptId: AuditLog.id,
        since: AuditLog.timestamp,
      })
      .from(SubscriptionsTable)
      .innerJoin(InvoicesTable, eq(InvoicesTable.id, SubscriptionsTable.current_invoice_id))
      .innerJoin(
        AuditLog,
        and(
          eq(AuditLog.merchant_id, SubscriptionsTable.merchant_id),
          eq(AuditLog.subscription_id, SubscriptionsTable.id),
          eq(AuditLog.to_state, "charging"),
        ),
      )
      .where(eq(SubscriptionsTable.state, "charging"))
      .orderBy(SubscriptionsTable.id, desc(AuditLog.timestamp));

    for (const { id, merchantId, invoice, attemptId, since } of charging) {
      if (!since || Date.now() - since.getTime() < UNCONFIRMED_AFTER_MS) continue;
      const firstReport = await db
        .insert(ProcessedEventsTable)
        .values({
          merchant_id: merchantId,
          subscription_id: id,
          idempotency_key: `charge:unconfirmed:${attemptId}`,
          cached_state: "charging",
          cached_context: { eventType: "unconfirmed_charge", invoiceId: invoice.id },
        })
        .onConflictDoNothing()
        .returning({ id: ProcessedEventsTable.id });
      if (firstReport.length === 0) continue;

      this.logger.warn("Charge never got an answer; left for a person to check with Nomba", {
        subscriptionId: id,
        invoiceId: invoice.id,
      });
      await emitWebhooks({
        event: "charge.unconfirmed",
        data: {
          subscription_id: id,
          invoice_id: invoice.id,
          amount_due: amountDue(invoice),
          charging_since: since.toISOString(),
        },
        merchant_id: merchantId,
      }).catch((err) => this.logger.error("Failed to emit charge.unconfirmed", err as Error, { subscriptionId: id }));
    }
  }

  async processCharge(
    data: ChargeSubscriptionData,
    billingHandler: BillingHandler,
  ) {
    // Verify subscription is still in a chargeable state
    const [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, data.subscriptionId)).limit(1);
    if (!sub || sub.state !== 'active') {
      this.logger.info('Subscription not in chargeable state — skipping', {
        subscriptionId: data.subscriptionId,
        state: sub?.state ?? 'not_found',
      });
      return;
    }

    // The job is for one billing date. If the subscription has moved on since it
    // was queued (another job billed it), there is nothing left to do. If it is
    // still due, the next poll queues a fresh job.
    if (!sub.next_billing_at || data.idemKey !== renewalKey(sub.id, sub.next_billing_at)) {
      this.logger.info('Charge job is for another billing date — skipping', { subscriptionId: sub.id });
      return;
    }

    const plan = await this.billingHelper.getPlanById(data.planId);
    if (await this.isPeriodAlreadyBilled(sub.id, data.idemKey, sub.next_billing_at)) {
      await this.advanceSettledPeriod(sub.id, plan);
      return;
    }

    const defaultPaymentMethod =
      await this.billingHelper.getDefaultPaymentMethod(data.customerId);
    if (!defaultPaymentMethod) {
      this.logger.info('No default payment method — skipping charge', {
        subscriptionId: data.subscriptionId,
        customerId: data.customerId,
      });
      return;
    }
    const credits = await db
      .select()
      .from(CreditsTable)
      .where(
        and(
          eq(CreditsTable.subscription_id, data.subscriptionId),
          gt(CreditsTable.amount, CreditsTable.amount_consumed),
        ),
      );
    const amountToCharge = await ProrationHelper.applyCreditsToCharge(
      plan.amount,
      credits.map((credit) => ({
        id: credit.id,
        amount: credit.amount,
        amount_consumed: credit.amount_consumed,
      })),
    );


    const [invoice] = await db
      .insert(InvoicesTable)
      .values({
        subscription_id: data.subscriptionId,
        merchant_id: data.merchantId,
        amount: `${amountToCharge.netCharge}`,
        due_date: new Date(),
        metadata: {creditApplied: amountToCharge.creditApplied}
      })
      .returning();
    if (!invoice)
      throw new Error(
        `Invoice for subscription ${data.subscriptionId} could not be made`,
      );

    const result = await billingHandler.bill({
      subscriptionId: data.subscriptionId,
      invoiceId: invoice.id,
      // Charge what was invoiced: the plan price minus any credit just used.
      amount: Number(invoice.amount),
      paymentMethodToken: defaultPaymentMethod.nomba_token,
      idempotencyKey: data.idemKey,
    });

    if (result.status === "paid") {
      await this.handleSuccessfulPayment(data.subscriptionId, invoice, plan);
    } else if (result.status === "already_processing") {
      // Another job got to this renewal first. No charge was attempted here, so
      // it isn't a failure: drop this job's invoice and tell nobody.
      await db.update(InvoicesTable).set({ status: "void" }).where(eq(InvoicesTable.id, invoice.id));
    } else if (!result.alreadyHandled) {
      await this.handleFailedPayment(data.subscriptionId, invoice.id, data.merchantId);
    }
  }

  /**
   * Has this billing period already been through a charge? True for a renewal
   * that failed and was then recovered on another rail, which leaves the
   * subscription active with its old billing date.
   */
  private async isPeriodAlreadyBilled(subscriptionId: string, idemKey: string, dueAt: Date) {
    const [event] = await db
      .select({ id: ProcessedEventsTable.id })
      .from(ProcessedEventsTable)
      .where(
        and(
          eq(ProcessedEventsTable.subscription_id, subscriptionId),
          or(
            eq(ProcessedEventsTable.idempotency_key, `${idemKey}:cycle`),
            // Keys had no billing date before, so an old one counts for this
            // period only if it was recorded after the period fell due.
            and(
              eq(ProcessedEventsTable.idempotency_key, `billing:${subscriptionId}:cycle`),
              gte(ProcessedEventsTable.created_at, dueAt),
            ),
          ),
        ),
      )
      .limit(1);
    return Boolean(event);
  }

  /** Move a settled subscription to its next billing date, without charging. */
  private async advanceSettledPeriod(subscriptionId: string, plan: Plan) {
    const now = new Date();
    const nextBillingDate = getNextBillingDate(now, plan.interval, plan.interval_count);
    await db
      .update(SubscriptionsTable)
      .set({ next_billing_at: nextBillingDate, current_period_start: now, current_period_end: nextBillingDate })
      .where(
        and(
          eq(SubscriptionsTable.id, subscriptionId),
          eq(SubscriptionsTable.state, "active"),
          lte(SubscriptionsTable.next_billing_at, now),
        ),
      );
    this.logger.info('Period already billed — moved to the next billing date', {
      subscriptionId,
      nextBilling: nextBillingDate.toISOString(),
    });
  }

  async processTrialConversion(data: TrialConversionData) {
    const plan = await this.billingHelper.getPlanById(data.planId);
    const now = new Date();

    const [invoice] = await db
      .insert(InvoicesTable)
      .values({
        subscription_id: data.subscriptionId,
        merchant_id: data.merchantId,
        amount: `${plan.amount}`,
        currency: "NGN",
        description: `First invoice after trial — ${plan.name}`,
        due_date: now,
      })
      .returning();

    if (!invoice) {
      throw new Error(
        `Trial invoice for subscription ${data.subscriptionId} could not be created`,
      );
    }

    // Schedule first billing — same as a regular charge but marks trial end
    const nextDate = getNextBillingDate(
      now,
      plan.interval,
      plan.interval_count,
    );
    await BillingHelper.updateSubscriptionNextBillingDate(
      data.subscriptionId,
      nextDate,
    );

    this.logger.info("Trial converted to paid", {
      subscriptionId: data.subscriptionId,
      invoiceId: invoice.id,
      nextBilling: nextDate.toISOString(),
    });
  }

  private async handleSuccessfulPayment(
    subscriptionId: string,
    invoice: typeof InvoicesTable.$inferSelect,
    plan: Plan,
  ) {
    await markPaidByCard(invoice.id, invoice.amount);

    const nextBillingDate = getNextBillingDate(
      new Date(),
      plan.interval,
      plan.interval_count,
    );
    await BillingHelper.updateSubscriptionNextBillingDate(
      subscriptionId,
      nextBillingDate,
    );
  }

  private async handleFailedPayment(subId: string, invoiceId: string, merchantId: string) {
    const [subscription] = await db
      .select()
      .from(SubscriptionsTable)
      .where(eq(SubscriptionsTable.id, subId));

    if (!subscription) return;

    // Part of the money arrived while the card was being charged: a person decides.
    const [failedInvoice] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, invoiceId)).limit(1);
    if (isUnderReview(failedInvoice)) {
      this.logger.warn('Charge declined, but part of the money has arrived; left for a person to review', {
        subscriptionId: subId,
        invoiceId,
      });
      return;
    }

    const shouldRetry =
      subscription.retry_count < subscription.policy.maxRetries;

    // Use retry timing engine for smart scheduling
    const nextAttempt = nextRetryAt({
      currentTime: new Date(),
      retryCount: subscription.retry_count,
      policy: subscription.policy as DunningPolicy,
    });

    await db
      .update(InvoicesTable)
      .set({
        status: shouldRetry ? "pending_retry" : "uncollectible",
        next_attempt_at: nextAttempt,
      })
      .where(eq(InvoicesTable.id, invoiceId));

    // Tell the merchant's endpoints now, not only after the first retry fails
    // an hour later, so a customer-facing service (messages, a voice agent) can
    // act while the failure is fresh. Signed per endpoint, as in the cascade.
    await emitWebhooks({
      event: 'payment.failed',
      data: {
        subscription_id: subId,
        invoice_id: invoiceId,
        state: subscription.state,
        amount_due: failedInvoice ? amountDue(failedInvoice) : 0,
        failure_reason: subscription.last_failure_reason,
      },
      merchant_id: merchantId,
    }).catch(() => undefined);

    // Schedule cascade coordinator to handle the failure
    if (BillingsQueue) {
      const [sub] = await db.select().from(SubscriptionsTable).where(eq(SubscriptionsTable.id, subId)).limit(1);
      const [inv] = await db.select().from(InvoicesTable).where(eq(InvoicesTable.id, invoiceId)).limit(1);
      const amount = inv ? Number(inv.amount) : 0;
      await BillingsQueue.add(
        'cascade_retry',
        {
          subscriptionId: subId,
          invoiceId,
          amount,
          merchantId: sub?.merchant_id ?? subscription.merchant_id,
          retryCount: subscription.retry_count,
        },
        {
          delay: shouldRetry ? nextAttempt.getTime() - Date.now() : 5000,
          jobId: retryJobId(subId, invoiceId, subscription.retry_count),
        },
      );
    }
  }
}

export const BillingWorker = process.env.REDIS_URL
  ? new Worker(
      "billings",
      async (job: Job<BillingJobData>) => {
    const logger = new GlobalLogger("Billing Worker");
    const billingService = new BillingService(new BillingHelper(), logger);

    try {
      switch (job.name) {
        case "poll_subscriptions":
          await billingService.pollForPendingSubscriptions();
          await billingService.pollForEndingTrials();
          await billingService.reportUnconfirmedCharges();
          break;
        case "charge": {
          if (!isChargeData(job.data)) {
            throw new Error("Invalid charge job data");
          }
          const merchantId = job.data.merchantId;
          const billingHandler = createBillingHandler(merchantId);
          await billingService.processCharge(job.data, billingHandler);
          break;
        }
        case "cascade_retry": {
          const data = job.data as CascadeRetryData;
          const coordinator = createCascadeCoordinator(data.merchantId);
          const paymentMethod = await new BillingHelper().getDefaultPaymentMethodBySubId(data.subscriptionId);
          if (!paymentMethod) {
            logger.info('No payment method for cascade retry — skipping', { subscriptionId: data.subscriptionId });
            return;
          }
          await coordinator.processRetry({
            subscriptionId: data.subscriptionId,
            invoiceId: data.invoiceId,
            amount: data.amount,
            paymentMethodToken: paymentMethod.nomba_token,
            retryCount: data.retryCount,
          });
          break;
        }
        case "va_expiry_check": {
          const data = job.data as VAExpiryData;
          const coordinator = createCascadeCoordinator(data.merchantId);
          await coordinator.handleVAExpiry(data.subscriptionId, data.invoiceId, data.merchantId);
          break;
        }
        case "grace_expiry_check": {
          const data = job.data as GraceExpiryData;
          const coordinator = createCascadeCoordinator(data.merchantId);
          await coordinator.handleGraceExpiry(data.subscriptionId, data.merchantId, data.invoiceId);
          break;
        }
        case "trial_conversion": {
          const data = job.data as TrialConversionData;
          await billingService.processTrialConversion(data);
          break;
        }
        default:
          throw new Error(`Unknown job: ${job.name}`);
      }
    } catch (err) {
      logger.error(`Job failed: ${job.name}`, err as Error);
      throw err;
    }
  },
  { connection: { url: process.env.REDIS_URL! } },
)
  : null;
