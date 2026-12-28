# Threat model

## What we protect

1. The truth about whether a cycle is paid.
2. Each merchant's data from every other merchant.
3. Customers' contact and payment details.
4. API keys, webhook secrets and provider credentials.

## Who can reach what

| Entry point | Trusted because | Rule |
|---|---|---|
| `/v1/*` | API key, stored only as a SHA-256 hash | Fail closed. Runs as `railswitch_app` with RLS on |
| `/webhooks/nomba` | Nomba's HMAC signature | Can mark a cycle paid, so a request without a valid signature must be refused |
| `/v1/portal/subscription/*` | Signed, expiring customer token | One customer's own subscription only |
| `/v1/auth/register`, `/login` | Public | Rate-limited |
| `/health`, `/status` | Public | No tenant data, no secrets |
| Webhooks we send to merchants | Not trusted: the merchant picks the address | Send only through `src/webhooks/target.ts`: https to public addresses, no redirects |
| Billing worker | Internal | Bypasses RLS, so every query must name the merchant or subscription |

## Attacks to design against

- **Fake or replayed payment events.** Check the signature, then the processed-event record, then the state machine.
- **Two events at once.** The row lock and version check decide; the loser does nothing.
- **Reading another merchant's data** with a valid key and a guessed ID. RLS returns nothing; answer 404, not 403.
- **Pointing a webhook at our own network** to reach private services or cloud metadata. The address is checked when it is saved and again on every send, after the host name is looked up.
- **Prompt injection** through names or merchant templates. Model output is checked by `src/ai/dunning-checks.ts` and replaced by the template if it fails.
- **Leaks through logs.** Never log keys, tokens, secrets, full account numbers or request bodies.

## Not worth defending here

- Someone who already controls the server, database or Fly account.
- Local development defaults such as the `docker-compose.yml` password. They must never work in production.
- Denial of service beyond basic rate limits.
