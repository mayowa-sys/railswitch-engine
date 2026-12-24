// What we send Nomba and how we read the reply, against their documented API.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RealNombaClient } from '../../src/rails/real-nomba-client.js';
import { accountReference, cardReference, invoiceIdFrom, koboToNaira, nairaToKobo } from '../../src/rails/nomba-format.js';

let reply: unknown;
const sent: { url: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/auth/token/issue')) return Response.json({ data: { access_token: 'secret-token-value' } });
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json(reply);
  });
});
afterEach(() => vi.unstubAllGlobals());

const client = (subAccountId = '') =>
  new RealNombaClient({ clientId: 'c', clientSecret: 's', accountId: 'a', subAccountId, baseUrl: 'https://nomba.test' });
const charge = (data: unknown, opts = {}) => {
  reply = { code: '00', description: 'Success', data };
  return client().chargeCard({
    token: 'tok', amount: 500_000, currency: 'NGN', customerId: 'cus_1', customerEmail: 'ada@example.com',
    invoiceId: 'inv_abc-_12345', merchantTxRef: 'billing:sub_1:1:charge', ...opts,
  });
};

describe('RealNombaClient.chargeCard', () => {
  it('charges ₦5,000 for 500,000 kobo, with a reference that names the invoice', async () => {
    await charge({ status: true });
    const { order } = sent[0]!.body;
    expect(order).toMatchObject({ amount: 5000, currency: 'NGN', customerEmail: 'ada@example.com' });
    expect(order.callbackUrl).toBeTruthy();
    expect(invoiceIdFrom(order.orderReference)).toBe('inv_abc-_12345');
  });

  it('reads data.status, where true means paid', async () => {
    expect(await charge({ status: true })).toMatchObject({ status: 'succeeded', amount: 500_000 });
    expect(await charge({ status: false, message: 'Insufficient funds' })).toMatchObject({
      status: 'failed', reason: 'insufficient_funds', retryable: true,
    });
  });

  it.each([
    ['51', 'Insufficient Funds', 'insufficient_funds', true],
    ['51', undefined, 'insufficient_funds', true],
    ['54', 'Expired Card', 'card_expired', false],
    ['91', 'Issuer or switch inoperative', 'bank_unavailable', true],
    ['05', 'Do not honor', 'unknown', false],
  ])('understands response code %s (%s)', async (responseCode, message, reason, retryable) => {
    expect(await charge({ status: false, responseCode, message })).toMatchObject({ status: 'failed', reason, retryable });
  });

  it("doesn't keep retrying a card that wants a one-time code", async () => {
    expect(await charge({ status: false, otpRequired: true, transactionId: 't' })).toMatchObject({ status: 'failed', retryable: false });
  });

  it('refuses to charge without the email Nomba requires', async () => {
    await expect(charge({ status: true }, { customerEmail: undefined })).rejects.toThrow('email');
    expect(sent).toHaveLength(0);
  });
});

describe('RealNombaClient.createVirtualAccount', () => {
  const open = (sub?: string) =>
    client(sub).createVirtualAccount({ amount: 500_000, currency: 'NGN', reference: 'inv_abc-_12345', expiresInDays: 7, beneficiaryName: 'RailSwitch' });

  it('locks the account to ₦5,000 and never logs the access token', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info')];
    reply = { code: '00', data: { bankAccountNumber: '0123456789', bankName: 'Nombank' } };
    expect(await open()).toMatchObject({ accountNumber: '0123456789', bankName: 'Nombank' });
    expect(sent[0]!.url).toBe('https://nomba.test/v1/accounts/virtual');
    expect(sent[0]!.body.expectedAmount).toBe(5000);
    expect(sent[0]!.body.expiryDate).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(sent[0]!.body.accountRef.length).toBeGreaterThanOrEqual(16);
    expect(invoiceIdFrom(sent[0]!.body.accountRef)).toBe('inv_abc-_12345');
    expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain('secret-tok');
    await open('sub-1');
    expect(sent[1]!.url).toBe('https://nomba.test/v1/accounts/virtual/sub-1');
  });

  it('fails rather than inventing an account number', async () => {
    reply = { code: '99', description: 'Not allowed', data: null };
    await expect(open()).rejects.toThrow('Not allowed');
  });
});

describe('Nomba formats', () => {
  it('converts money both ways without drift', () => {
    for (const kobo of [1, 29, 5_000, 101_40, 999_999_99]) expect(nairaToKobo(koboToNaira(kobo))).toBe(kobo);
  });

  it('gives each attempt its own reference', () => {
    expect(cardReference('inv_1', 'a')).toBe(cardReference('inv_1', 'a'));
    expect(cardReference('inv_1', 'a')).not.toBe(cardReference('inv_1', 'b'));
    expect(invoiceIdFrom(accountReference('inv_1'))).toBe('inv_1');
    expect(invoiceIdFrom('inv_1')).toBe('inv_1');
  });
});
