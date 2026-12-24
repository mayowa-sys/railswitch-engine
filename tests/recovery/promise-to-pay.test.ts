import { describe, it, expect } from 'vitest';
import { checkPromiseDate, readPromise, withoutPromise, promiseJobId } from '../../src/recovery/promise-to-pay.js';

const now = new Date('2026-12-09T15:00:00Z');

describe('checkPromiseDate', () => {
  it('accepts a date within 31 days and runs at 10:00 WAT', () => {
    const r = checkPromiseDate('2026-12-28', now);
    expect(r).toEqual({ ok: true, runAt: new Date('2026-12-28T09:00:00Z') });
  });

  it('rejects today and past dates', () => {
    expect(checkPromiseDate('2026-12-09', now)).toEqual({ ok: false, reason: 'not_in_future' });
    expect(checkPromiseDate('2026-11-30', now)).toEqual({ ok: false, reason: 'not_in_future' });
  });

  it('rejects dates more than 31 days ahead', () => {
    expect(checkPromiseDate('2027-01-09', now).ok).toBe(true);
    expect(checkPromiseDate('2027-01-10', now)).toEqual({ ok: false, reason: 'too_far_ahead' });
  });

  it('rejects malformed and impossible dates', () => {
    expect(checkPromiseDate('28/12/2026', now)).toEqual({ ok: false, reason: 'invalid_date' });
    expect(checkPromiseDate('2026-02-30', now)).toEqual({ ok: false, reason: 'invalid_date' });
    expect(checkPromiseDate('', now)).toEqual({ ok: false, reason: 'invalid_date' });
  });
});

describe('promise metadata', () => {
  it('reads a stored promise and ignores junk', () => {
    const meta = {
      other: 1,
      promise_to_pay: { date: '2026-12-28', invoice_id: 'inv_1', job_id: promiseJobId('sub_1', 'inv_1'), created_at: 'x' },
    };
    expect(readPromise(meta)?.job_id).toBe('promise-sub_1-inv_1');
    expect(readPromise({ promise_to_pay: { date: 5 } })).toBeNull();
    expect(readPromise(null)).toBeNull();
  });

  it('removes only the promise', () => {
    expect(withoutPromise({ other: 1, promise_to_pay: {} })).toEqual({ other: 1 });
    expect(withoutPromise(null)).toEqual({});
  });
});
