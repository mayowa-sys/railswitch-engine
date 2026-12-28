// Where webhooks may be sent. Merchants choose the address and anyone can register,
// so it must never lead into our own network: only public addresses are called.

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const TIMEOUT_MS = 10_000;

const listOf = (...subnets: string[]): BlockList => {
  const list = new BlockList();
  for (const subnet of subnets) {
    const [address, prefix] = subnet.split('/') as [string, string];
    list.addSubnet(address, Number(prefix), address.includes(':') ? 'ipv6' : 'ipv4');
  }
  return list;
};

const LOOPBACK = listOf('127.0.0.0/8', '::1/128');

/** Every IPv4 range that isn't on the public internet, from IANA's special-purpose registry. */
const RESERVED_V4 = listOf(
  '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12',
  '192.0.0.0/24', '192.0.2.0/24', '192.88.99.0/24', '192.168.0.0/16', '198.18.0.0/15',
  '198.51.100.0/24', '203.0.113.0/24', '224.0.0.0/4', '240.0.0.0/4',
);

/**
 * Public IPv6 addresses all come from this one range, so anything else is refused:
 * loopback, private, link-local, multicast and IPv4 written as IPv6.
 */
const PUBLIC_V6 = listOf('2000::/3');
/** Parts of it that are reserved, or that wrap an IPv4 address (Teredo and 6to4). */
const RESERVED_V6 = listOf('2001::/23', '2001:db8::/32', '2002::/16', '3fff::/20');

/** Local servers are fine on a developer's machine. Anything not marked as one is treated as live. */
const allowsLocal = () => ['development', 'test'].includes(process.env.NODE_ENV ?? '');

export class RefusedAddressError extends Error {}

export function isAllowedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (allowsLocal() && LOOPBACK.check(address, family === 6 ? 'ipv6' : 'ipv4')) return true;
  return family === 4
    ? !RESERVED_V4.check(address, 'ipv4')
    : PUBLIC_V6.check(address, 'ipv6') && !RESERVED_V6.check(address, 'ipv6');
}

/** What is wrong with a webhook URL, in words for the merchant, or undefined if it can be used. */
export function webhookUrlProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || !URL.canParse(value)) return 'url must be a full web address';
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowsLocal())) return 'url must start with https://';
  if (url.username || url.password) return 'url must not contain a username or password';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isAllowedAddress(host)) return 'url must be a public address';
  return undefined;
}

/**
 * Finds the address of a host name and checks it. The request connects to what this
 * returns, so the name can't point somewhere else between the check and the call.
 */
const lookupPublic: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err, '');
    const [first] = found;
    if (!first || !found.every(({ address }) => isAllowedAddress(address))) {
      return callback(new RefusedAddressError('The host name leads to a private address'), '');
    }
    if (options.all) callback(null, found);
    else callback(null, first.address, first.family);
  });
};

/**
 * POST a webhook and return the status the merchant's server answered with.
 * Redirects aren't followed: they could lead anywhere. Rejects if there is no answer.
 */
export async function postWebhook(address: string, headers: Record<string, string>, body: string): Promise<number> {
  const problem = webhookUrlProblem(address);
  if (problem) throw new RefusedAddressError(problem);
  const url = new URL(address);

  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST',
      headers,
      agent: false, // a new connection each time, so each one is checked
      lookup: lookupPublic,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    request.on('error', reject);
    request.on('response', (response) => {
      // Only the status matters. Throw the rest away, and ignore a reply that breaks off.
      response.on('error', () => undefined).resume();
      resolve(response.statusCode ?? 0);
    });
    request.end(body);
  });
}
