# RailSwitch Engine

Multi-tenant subscription billing and payment recovery for Nigerian payment rails. `README.md` covers the architecture and API.

- What we're building and what wins a trade-off: @docs/PRODUCT.md
- Threat model and security rules: @docs/SECURITY.md

## Check your work

Use the `verify` skill before calling any change done. It runs what CI runs, then follows a failed renewal to recovery on a live server.

## Things that will bite you

- **Money is in kobo** in the database and events. Only `/v1/recovery` responses use naira, and those fields end in `_naira`. Nomba also uses naira, so convert only through `src/rails/nomba-format.ts`. Customer messages must show naira too.
- **Change subscription state only through `SubscriptionWrapper`.** It holds the row lock, version check, idempotency record and audit entry.
- **`db` has two scopes.** Inside a `/v1` request it is limited to one merchant. In workers and provider webhooks it sees every merchant, so filter by merchant yourself.
- **An idempotency key must name the billing cycle**, not just the subscription. Otherwise the next renewal looks like a repeat.
- **Imports end in `.js`**, including imports of `.ts` files.
- **`.env` can hold real Nomba credentials.** Set `NOMBA_CLIENT_ID=` to force the mock client.
- **Schema changes** go in `src/schema/`, then `npm run migration:generate`. A new tenant table also needs an RLS policy and a cross-tenant test.

## Ask first

Deploying, touching the live Fly app or its database, and opening or merging a PR.
