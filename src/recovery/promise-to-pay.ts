//
// Promise to pay: the customer names the day they'll have money (usually payday)
// and the card is retried then, instead of on the cascade's own schedule.
//
// Pure helpers only: date rules and job ids. The route wires them to BullMQ.

export const MAX_PROMISE_DAYS = 31;

/** Retry at 10:00 WAT (09:00 UTC): inside the 10:00–14:00 liquidity window. */
const RETRY_HOUR_UTC = 9;

export type PromiseDateCheck =
  | { ok: true; runAt: Date }
  | { ok: false; reason: 'invalid_date' | 'not_in_future' | 'too_far_ahead' };

/** Validates a YYYY-MM-DD date and returns when the retry should run. */
export function checkPromiseDate(date: string, now: Date): PromiseDateCheck {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return { ok: false, reason: 'invalid_date' };
  const [, y, m, d] = match.map(Number) as [number, number, number, number];
  const runAt = new Date(Date.UTC(y, m - 1, d, RETRY_HOUR_UTC));
  // Rejects dates like 2026-02-30 that Date.UTC would roll over.
  if (runAt.getUTCFullYear() !== y || runAt.getUTCMonth() !== m - 1 || runAt.getUTCDate() !== d) {
    return { ok: false, reason: 'invalid_date' };
  }
  const todayUtc = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = (Date.UTC(y, m - 1, d) - todayUtc) / 86_400_000;
  if (days < 1) return { ok: false, reason: 'not_in_future' };
  if (days > MAX_PROMISE_DAYS) return { ok: false, reason: 'too_far_ahead' };
  return { ok: true, runAt };
}

export function promiseJobId(subscriptionId: string, invoiceId: string): string {
  return `promise-${subscriptionId}-${invoiceId}`;
}

export interface PromiseToPay {
  date: string;
  invoice_id: string;
  job_id: string;
  created_at: string;
}

/** Reads the promise stored in subscription metadata, if any. */
export function readPromise(metadata: unknown): PromiseToPay | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const p = (metadata as Record<string, unknown>).promise_to_pay;
  if (typeof p !== 'object' || p === null) return null;
  const { date, invoice_id, job_id, created_at } = p as Record<string, unknown>;
  if (typeof date !== 'string' || typeof invoice_id !== 'string' || typeof job_id !== 'string') return null;
  return { date, invoice_id, job_id, created_at: typeof created_at === 'string' ? created_at : '' };
}

export function withoutPromise(metadata: unknown): Record<string, unknown> {
  const copy = { ...((metadata as Record<string, unknown> | null) ?? {}) };
  delete copy.promise_to_pay;
  return copy;
}
