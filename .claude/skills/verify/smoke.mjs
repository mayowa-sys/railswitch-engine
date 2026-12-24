// Follows one failed renewal to recovery against a running engine.
// Run by verify.sh, which supplies the environment and a seeded subscription.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

const base = process.env.RAILSWITCH_URL;
const key = process.env.RAILSWITCH_API_KEY;
const id = process.env.DEMO_SUBSCRIPTION_ID;
assert(new URL(base).hostname === 'localhost', 'the smoke test only runs against localhost');

async function call(method, path, { auth = key, body, headers = {} } = {}) {
  const res = await fetch(new URL(path, base), {
    method,
    headers: {
      ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  return { status: res.status, body: await res.json() };
}
const recovery = async () => (await call('GET', `/v1/recovery/${id}`)).body;
// Signs the way Nomba documents it; no secret sends the event unsigned.
const nomba = (event, secret) => {
  const { merchant: m, transaction: t } = event.data;
  const at = new Date().toISOString();
  const text = [event.event_type, event.requestId, m.userId, m.walletId, t.transactionId, t.type, t.time, t.responseCode, at].join(':');
  const headers = secret
    ? { 'nomba-signature': createHmac('sha256', secret).update(text).digest('base64'), 'nomba-timestamp': at }
    : {};
  return call('POST', '/webhooks/nomba', { auth: null, body: JSON.stringify(event), headers });
};
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (err) {
    console.log(`  FAIL  ${name}\n        ${err.message}`);
    process.exit(1);
  }
}

for (let i = 0; ; i++) {
  try { await fetch(new URL('/health', base)); break; } catch {
    if (i === 60) { console.log('  FAIL  the engine did not start'); process.exit(1); }
    await new Promise((r) => setTimeout(r, 250));
  }
}

await check('Postgres is reachable', async () => {
  const { body } = await call('GET', '/status', { auth: null });
  assert.match(JSON.stringify(body), /"postgres":\{"status":"ok"/);
});
await check('no key and a bad key are refused', async () => {
  assert.equal((await call('GET', `/v1/recovery/${id}`, { auth: null })).status, 401);
  assert.equal((await call('GET', `/v1/recovery/${id}`, { auth: `${key}x` })).status, 401);
});
await check("another merchant can't see the subscription", async () => {
  const other = await call('POST', '/v1/auth/register', {
    auth: null,
    body: JSON.stringify({ name: 'Other', email: `${randomUUID()}@example.com`, password: randomUUID() }),
  });
  assert.equal(other.status, 201);
  assert.equal((await call('GET', `/v1/recovery/${id}`, { auth: other.body.api_key })).status, 404);
});

let owed;
await check('a failed renewal is waiting for recovery', async () => {
  owed = await recovery();
  assert.equal(owed.state, 'retrying');
  assert.equal(owed.amount_due_naira, 5000);
});
await check('a transfer account opens', async () => {
  assert.equal((await call('POST', `/v1/recovery/${id}/transfer-account`)).status, 200);
  const now = await recovery();
  assert.equal(now.state, 'va_fallback');
  assert(now.transfer_account?.account_number);
});

const funded = {
  event_type: 'payment_success',
  requestId: `verify-${randomUUID()}`,
  data: {
    merchant: { userId: 'u1', walletId: 'w1' },
    transaction: {
      transactionId: 'verify', type: 'vact_transfer', time: new Date().toISOString(), responseCode: '',
      transactionAmount: 5000, aliasAccountReference: `railswitch_${owed.invoice_id}`,
    },
  },
};
await check('an unsigned or forged payment webhook changes nothing', async () => {
  assert.equal((await nomba(funded)).status, 401);
  assert.equal((await nomba(funded, 'wrong-secret')).status, 401);
  assert.equal((await recovery()).state, 'va_fallback');
});
await check('a signed payment recovers the subscription', async () => {
  assert.equal((await nomba(funded, process.env.NOMBA_WEBHOOK_SECRET)).status, 200);
  assert.equal((await recovery()).state, 'active');
});
await check('replaying the payment changes nothing', async () => {
  const before = await recovery();
  assert.equal((await nomba(funded, process.env.NOMBA_WEBHOOK_SECRET)).body.deduplicated, true);
  assert.deepEqual(await recovery(), before);
});
await check("a paid cycle can't be charged again", async () => {
  assert.equal((await call('POST', `/v1/recovery/${id}/retry-now`)).body.outcome, 'already_paid');
});
