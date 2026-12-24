// What has arrived for an invoice and what is still owed, in kobo.
//
// `amount_paid` counts everything that arrived, so a short payment, a top-up and
// an overpayment are all visible on the invoice. Whether the bill is settled is a
// separate question, answered by `status`.

import { and, eq, ne, sql } from 'drizzle-orm';
import { db } from '../db/client.js';
import { InvoicesTable } from '../schema/invoices.schema.js';
import { ProcessedEventsTable } from '../schema/processed_events.schema.js';
import type { SubscriptionsTable } from '../schema/subscriptions.schema.js';

type Invoice = typeof InvoicesTable.$inferSelect;

/** Whole kobo: an invoice can hold a fraction of one, but nobody can pay it. */
export const invoicedAmount = (invoice: Invoice): number => Math.round(Number(invoice.amount));

export const amountDue = (invoice: Invoice): number =>
  Math.max(0, invoicedAmount(invoice) - Number(invoice.amount_paid));

/**
 * Money arrived but the bill isn't settled. A person decides what happens next, so
 * nothing may charge the card or ask the customer for the full amount meanwhile.
 */
export const isUnderReview = (invoice: Invoice | undefined | null): boolean =>
  Boolean(invoice && invoice.status !== 'paid' && Number(invoice.amount_paid) > 0);

/**
 * The card was charged for the whole bill. Does nothing if Nomba's webhook got here
 * first, so the payment is counted once whichever arrives first.
 */
export async function markPaidByCard(invoiceId: string, amount: number | string): Promise<void> {
  await db
    .update(InvoicesTable)
    .set({ status: 'paid', amount_paid: String(amount), paid_at: new Date() })
    .where(and(eq(InvoicesTable.id, invoiceId), ne(InvoicesTable.status, 'paid')));
}

/**
 * Adds a payment to the invoice, once per provider event however often it is sent.
 * Returns the invoice as it now stands.
 *
 * `unlessPaid` is for card payments: the charge itself may already have recorded
 * the money, and then its webhook is the same payment, not a second one.
 */
export async function recordReceipt(
  invoice: Invoice,
  subscription: Pick<typeof SubscriptionsTable.$inferSelect, 'id' | 'merchant_id' | 'state'>,
  receipt: { requestId: string; amount: number; unlessPaid?: boolean },
): Promise<{ invoice: Invoice; isNew: boolean }> {
  return db.transaction(async (tx) => {
    const recorded = await tx
      .insert(ProcessedEventsTable)
      .values({
        merchant_id: subscription.merchant_id,
        subscription_id: subscription.id,
        idempotency_key: `nomba:received:${receipt.requestId}`,
        cached_state: subscription.state,
        cached_context: { eventType: 'receipt', invoiceId: invoice.id, amount: receipt.amount },
      })
      .onConflictDoNothing()
      .returning({ id: ProcessedEventsTable.id });
    const isNew = recorded.length > 0;

    if (isNew) {
      const [updated] = await tx
        .update(InvoicesTable)
        .set({ amount_paid: sql`${InvoicesTable.amount_paid} + ${receipt.amount}` })
        .where(and(eq(InvoicesTable.id, invoice.id), receipt.unlessPaid ? ne(InvoicesTable.status, 'paid') : undefined))
        .returning();
      if (updated) return { invoice: updated, isNew };
    }
    const [current] = await tx.select().from(InvoicesTable).where(eq(InvoicesTable.id, invoice.id));
    return { invoice: current ?? invoice, isNew };
  });
}
