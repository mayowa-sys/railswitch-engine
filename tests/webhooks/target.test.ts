// Merchants choose where webhooks go, so these must never reach our own network.
// Requires a migrated Postgres for the API and delivery tests.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import dns from 'node:dns';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { app } from '../../src/app.js';
import { serve } from '../support/serve.js';
import { db, pool } from '../../src/db/client.js';
import { hashApiKey } from '../../src/middleware/api-key.js';
import { ApiKeysTable } from '../../src/schema/api_keys.schema.js';
import { MerchantsTable } from '../../src/schema/merchants.schema.js';
import { WebhookEndpointsTable } from '../../src/schema/webhook_endpoints.schema.js';
import { WebhookDeliveryAttemptsTable } from '../../src/schema/webhook_events.schema.js';
import { emitWebhooks } from '../../src/webhooks/emitter.js';
import { isAllowedAddress, postWebhook, RefusedAddressError, webhookUrlProblem } from '../../src/webhooks/target.js';

const api = await serve(app);

/** A server on this computer, standing in for something private. */
let connections = 0;
let seen: string[] = [];
const inside = await serve((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  req.resume();
  if (req.url === '/moved') res.writeHead(307, { location: '/secret' }).end();
  else res.writeHead(200).end();
});
inside.on('connection', () => { connections++; });
const port = (inside.address() as AddressInfo).port;

type Found = { address: string; family: number };
/** Makes every host name lead to these addresses. */
const resolveTo = (...addresses: string[]) =>
  vi.spyOn(dns, 'lookup').mockImplementation(((_host: string, _options: unknown, done: (err: null, found: Found[]) => void) =>
    done(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })))) as unknown as typeof dns.lookup);

beforeEach(() => {
  connections = 0;
  seen = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

describe('which addresses may be called, once live', () => {
  beforeEach(() => vi.stubEnv('NODE_ENV', 'production'));

  it.each([
    ['this computer', '127.0.0.1'], ['this computer', '127.8.8.8'], ['this computer, IPv6', '::1'],
    ['unspecified', '0.0.0.0'], ['unspecified, IPv6', '::'],
    ['private', '10.0.0.5'], ['private', '172.16.0.1'], ['private', '172.31.255.255'], ['private', '192.168.1.1'],
    ['private, IPv6', 'fc00::1'], ["private, Fly's own network", 'fdaa::3'],
    ['cloud metadata', '169.254.169.254'], ['link-local, IPv6', 'fe80::1'], ['carrier NAT', '100.64.0.1'],
    ['multicast', '224.0.0.1'], ['multicast, IPv6', 'ff02::1'], ['broadcast', '255.255.255.255'],
    ['IPv4 inside IPv6', '::ffff:10.0.0.5'], ['IPv4 inside IPv6, in hex', '::ffff:7f00:1'],
    ['NAT64', '64:ff9b::a00:5'], ['6to4', '2002:a00:5::1'], ['Teredo', '2001::1'],
    ['not an address', 'localhost'],
  ])('refuses %s: %s', (_name, address) => expect(isAllowedAddress(address)).toBe(false));

  it.each(['8.8.8.8', '100.63.255.255', '100.128.0.1', '172.32.0.1', '2606:4700::1111', '2a00:1450:4009::200e'])(
    'allows a public address: %s', (address) => expect(isAllowedAddress(address)).toBe(true));
});

describe('which webhook URLs may be saved', () => {
  it.each([
    undefined, '', 'example.com', 42, ['https://example.com'],
    'ftp://example.com/', 'file:///etc/passwd', 'http://example.com/', 'https://user:pass@example.com/',
    'https://127.0.0.1/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/', 'https://[::ffff:10.0.0.5]/', 'https://169.254.169.254/latest/',
  ])('refuses %j once live', (url) => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(webhookUrlProblem(url)).toMatch(/^url must /);
  });

  it('allows a public https address once live', () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(webhookUrlProblem('https://example.com/hooks?shop=1')).toBeUndefined();
  });

  it('allows http and this computer in development, but no other private address', () => {
    vi.stubEnv('NODE_ENV', 'development');
    expect(webhookUrlProblem('http://localhost:8080/hooks')).toBeUndefined();
    expect(webhookUrlProblem('http://127.0.0.1:8080/hooks')).toBeUndefined();
    expect(webhookUrlProblem('http://10.0.0.5/')).toBe('url must be a public address');
  });

  it('is strict when nobody has said this is a development machine', () => {
    vi.stubEnv('NODE_ENV', '');
    expect(webhookUrlProblem('http://localhost:8080/hooks')).toBe('url must start with https://');
  });
});

describe('sending a webhook', () => {
  it('connects to the address it checked, looked up once', async () => {
    const lookup = resolveTo('127.0.0.1');
    expect(await postWebhook(`http://shop.example:${port}/hook`, {}, '{}')).toBe(200);
    expect(seen).toEqual(['POST /hook']);
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('never connects when a public name leads to this computer', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    resolveTo('127.0.0.1');
    await expect(postWebhook(`https://shop.example:${port}/`, {}, '{}')).rejects.toThrow(RefusedAddressError);
    expect(connections).toBe(0);
  });

  it('refuses a name with one private address among public ones', async () => {
    resolveTo('8.8.8.8', '10.0.0.5');
    await expect(postWebhook('https://shop.example/', {}, '{}')).rejects.toThrow(RefusedAddressError);
  });

  it("doesn't follow a redirect", async () => {
    expect(await postWebhook(`http://127.0.0.1:${port}/moved`, {}, '{}')).toBe(307);
    expect(seen).toEqual(['POST /moved']);
  });
});

describe('merchant webhook endpoints', () => {
  async function merchant() {
    const mer = `mer_target${randomBytes(6).toString('hex')}`;
    const key = `sk_test_${mer}__${randomBytes(16).toString('base64url')}`;
    await db.insert(MerchantsTable).values({ id: mer, name: 'T', email: `${mer}@target.test`, company: 'T', password_hash: 'x' });
    await db.insert(ApiKeysTable).values({ merchant_id: mer, key_hash: hashApiKey(key), key_prefix: key.slice(0, 22), type: 'test' });
    const call = (method: 'post' | 'patch', path: string, url: unknown) =>
      request(api)[method](`/v1/webhooks/endpoints${path}`).set('Authorization', `Bearer ${key}`).send({ url });
    const saved = async () => (await db.select().from(WebhookEndpointsTable).where(eq(WebhookEndpointsTable.merchant_id, mer))).map((e) => e.url);
    const deliveries = () => db.select().from(WebhookDeliveryAttemptsTable).where(eq(WebhookDeliveryAttemptsTable.merchant_id, mer));
    return { mer, call, saved, deliveries };
  }

  it('refuses a private address when an endpoint is added or changed', async () => {
    const { call, saved } = await merchant();
    const refused = { error: { code: 'INVALID_REQUEST', message: 'url must be a public address' } };
    const added = await call('post', '', 'https://169.254.169.254/');
    expect([added.status, added.body]).toEqual([400, refused]);

    const good = await call('post', '', 'https://shop.example/hooks');
    expect(good.status).toBe(201);
    const changed = await call('patch', `/${good.body.id}`, 'https://10.0.0.5/');
    expect([changed.status, changed.body]).toEqual([400, refused]);
    expect(await saved()).toEqual(['https://shop.example/hooks']);

    expect((await call('patch', `/${good.body.id}`, 'https://shop.example/new')).status).toBe(200);
    expect(await saved()).toEqual(['https://shop.example/new']);
  });

  it.each([
    ['a private address saved before this check', 'https://10.0.0.5/', null],
    ['a redirect', `http://127.0.0.1:${port}/moved`, 307],
  ])('counts %s as a failed try, to be retried', async (_name, url, status_code) => {
    const { mer, deliveries } = await merchant();
    await db.insert(WebhookEndpointsTable).values({ merchant_id: mer, url, secret: 'whsec_test' });
    await emitWebhooks({ event: 'payment.failed', data: { n: 1 }, merchant_id: mer });
    await vi.waitFor(async () => expect(await deliveries()).toEqual([expect.objectContaining({ status: 'pending', attempts: 1, status_code })]));
    expect(seen).not.toContain('POST /secret');
  });
});
