import { SubscriptionWrapper } from '../wrapper/subscription-wrapper.js';
import { RailOrchestrator } from './orchestrator.js';
import type { SubscriptionContext } from '../state-machines/subscription.js';

export interface BillingInput {
  subscriptionId: string;
  invoiceId: string;
  amount: number;
  paymentMethodToken: string;
  idempotencyKey: string;
}

export type BillingStatus = 'paid' | 'failed' | 'already_processing';

export interface BillingResult {
  status: BillingStatus;
  state: string;
  context: SubscriptionContext;
  reason?: string;
  /** The decline changed nothing: Nomba's webhook reported it first, or the customer cancelled. */
  alreadyHandled?: boolean;
}

/** The key sent with a charge. Nomba's reference for the charge is made from it. */
export const chargeKey = (attemptKey: string): string => `${attemptKey}:charge`;

export class BillingHandler {
  constructor(
    private readonly wrapper: SubscriptionWrapper,
    private readonly orchestrator: RailOrchestrator,
  ) {}

  async bill(input: BillingInput): Promise<BillingResult> {
    const { subscriptionId, invoiceId, amount, paymentMethodToken, idempotencyKey } = input;

    const cycleResult = await this.wrapper.processEvent({
      subscriptionId,
      event: { type: 'CYCLE_BOUNDARY_REACHED', invoiceId },
      idempotencyKey: `${idempotencyKey}:cycle`,
    });

    // Only the call that started this charge may reach the card. Otherwise another
    // one is already charging, or the customer has just paused or cancelled.
    if (!cycleResult.transitioned) {
      return { status: 'already_processing', state: cycleResult.state, context: cycleResult.context };
    }

    return this.attemptCharge(subscriptionId, invoiceId, paymentMethodToken, amount, cycleResult.context, idempotencyKey);
  }

  async retry(input: BillingInput): Promise<BillingResult> {
    const { subscriptionId, invoiceId, amount, paymentMethodToken, idempotencyKey } = input;

    const retryResult = await this.wrapper.processEvent({
      subscriptionId,
      event: { type: 'RETRY_DUE' },
      idempotencyKey: `${idempotencyKey}:retry`,
    });

    if (!retryResult.transitioned) {
      return { status: 'already_processing', state: retryResult.state, context: retryResult.context };
    }

    return this.attemptCharge(subscriptionId, invoiceId, paymentMethodToken, amount, retryResult.context, idempotencyKey);
  }

  private async attemptCharge(
    subscriptionId: string,
    invoiceId: string,
    paymentMethodToken: string,
    amount: number,
    context: SubscriptionContext,
    idempotencyKey: string,
  ): Promise<BillingResult> {
    // Credit can cover the whole amount. There is nothing to ask the card for
    // then, and a provider would reject a charge of zero.
    const chargeResult = amount > 0
      ? await this.orchestrator.attemptCharge({
          context,
          paymentMethodToken,
          amount,
          invoiceId,
          idempotencyKey: chargeKey(idempotencyKey),
        })
      : { status: 'succeeded' as const, chargeId: `credit:${idempotencyKey}` };

    if (chargeResult.status === 'succeeded') {
      const result = await this.wrapper.processEvent({
        subscriptionId,
        event: { type: 'CHARGE_SUCCEEDED', chargeId: chargeResult.chargeId },
        idempotencyKey: `${idempotencyKey}:succeeded`,
      });
      return { status: 'paid', state: result.state, context: result.context };
    }

    return this.recordDecline({
      subscriptionId,
      idempotencyKey,
      reason: chargeResult.reason,
      retryable: chargeResult.retryable,
    });
  }

  /** A declined charge can be reported by the charge itself and by Nomba's webhook. The first one counts. */
  async recordDecline(input: {
    subscriptionId: string;
    /** The key of the attempt that was declined. */
    idempotencyKey: string;
    reason: string;
    retryable: boolean;
  }): Promise<BillingResult> {
    const { subscriptionId, idempotencyKey, reason, retryable } = input;
    const result = await this.wrapper.processEvent({
      subscriptionId,
      event: { type: 'CHARGE_FAILED', reason, retryable },
      idempotencyKey: `${idempotencyKey}:failed`,
    });
    return { status: 'failed', state: result.state, context: result.context, reason, alreadyHandled: !result.transitioned };
  }
}
