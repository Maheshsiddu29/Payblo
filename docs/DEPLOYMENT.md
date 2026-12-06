# Deployment (EX06)

How the hosted testnet demo is deployed. This file describes the plan. It
does not record that a deployment exists. Nothing in this repository
provisions infrastructure or broadcasts a transaction.

## Shape

| Piece | Where | Notes |
| --- | --- | --- |
| API and worker | One always-on container from `apps/api/Dockerfile` | One process serves HTTP and runs the job worker. Do not scale it down to zero: the worker and its tickers stop with it. |
| Database | Managed PostgreSQL | Migrations run automatically when the container starts. |
| Web | Vercel, root directory `apps/web` | Next.js. It calls the API only from the server. |

The browser never calls the API. `/pay` and `/orders/[id]` reach it through
server actions and server components using `PAYBLO_API_TOKEN`, so the API
needs no CORS allowlist and the token never reaches the browser. The browser
talks only to the user's own wallet and to the public chain RPC.

## Settings

Every value comes from the platform's secret store. None is baked into an
image or committed. Names and meanings are in `.env.example`.

API container:

- Required: `DATABASE_URL`, `RECIPIENT_ENCRYPTION_KEY`, `API_TOKENS`. Set
  `HOST=0.0.0.0` (the image sets it already) and the platform's `PORT`.
- EX02 observer: `CHAIN_RPC_URL`, `CHAIN_ID=296`, `VAULT_ADDRESS`,
  `VAULT_START_BLOCK`, `CHAIN_CONFIRMATIONS=0`.
- EX04 payouts: `COORDINATOR_PRIVATE_KEY`, `ATTESTOR_PRIVATE_KEY`,
  `CASHFREE_MODE`, and in sandbox mode `CASHFREE_BASE_URL`,
  `CASHFREE_CLIENT_ID` and `CASHFREE_CLIENT_SECRET`.
- HCS publisher: `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`, `HCS_TOPIC_ID`.
- Optional limits: `RATE_LIMIT_PER_MINUTE`, `MAX_DAILY_DEBIT_USDC`,
  `JOB_LEASE_SECONDS`.

Web (Vercel):

- Server only: `PAYBLO_API_URL` (the API's HTTPS URL), `PAYBLO_API_TOKEN`,
  `PAYBLO_SETTLEMENT_ASSET`.
- Public: `NEXT_PUBLIC_VAULT_ADDRESS`, `NEXT_PUBLIC_CHAIN_ID`,
  `NEXT_PUBLIC_CHAIN_RPC_URL`, `NEXT_PUBLIC_EXPLORER_TX_URL`. Never put a key
  in a `NEXT_PUBLIC_` variable: those are sent to every browser.

Each configured group is all-or-nothing. A partly set group stops startup,
and a group left blank leaves its job kinds unregistered. Those jobs are then
recorded as failed, not as done.

## Disclosures

- **Attestor in the same process.** For this demo the attestor key is held
  by the same API process that relays as coordinator. It is a different key
  and role, and startup refuses the same key for both, but anyone holding
  this container's secrets controls both roles. A production deployment
  moves the attestor to a separate service and key.
- **Simulator.** With `CASHFREE_MODE=simulator`, no Cashfree call is made.
  `/readyz` reports `payoutProvider: "cashfree-simulator"`, the startup log
  says SIMULATOR, and the on-chain provider reference is derived from the
  simulator's own provider id, so a simulated payout can never be mistaken
  for a sandbox one. Say so in any demo that uses it.
- **Webhooks.** `POST /webhooks/payout` verifies Cashfree's signature and
  then only queues an independent status read. A webhook never settles an
  order by itself. The signature scheme has not been checked against the
  live sandbox yet.
- **Testnet only.** The HCS client is fixed to Hedera testnet. No mainnet
  transaction is sent.

## Sequence

Each step that spends money or publishes something needs the team's explicit
approval first.

1. G0 preflight: confirm the hosting account, the testnet accounts and
   their funding, the settlement token, and Cashfree sandbox access.
2. EX01: deploy the vault and registry to Hedera testnet from the dry-run
   plan, then record the real addresses and the deployment block.
3. Create the managed PostgreSQL database.
4. Build and run the API container with the settings above. Check:
   - `GET /healthz` returns `{"status":"ok"}`.
   - `GET /readyz` returns `ready`, reports the observed vault, and reports
     the payout provider you expect.
   - The startup log names each enabled component.
5. In sandbox mode, register `https://<api-host>/webhooks/payout` as
   Cashfree's payout webhook URL.
6. Deploy the web app to Vercel with the web settings. Open `/`, `/pay` and
   an `/orders/<id>` URL in a private window, on desktop and on mobile.
7. Restart test: lock an order, restart the API container while the order
   is in flight, and confirm the timeline resumes. A job that was mid-effect
   is quarantined for review, never silently retried.

## Rollback

- Web: promote the previous Vercel deployment.
- API: redeploy the previous image tag with the same settings. Migrations
  run forward only and there are no down migrations. Before rolling back
  across a release that added one, check that the older code still satisfies
  the newer constraints (for example, 003 and 004 tightened `jobs` and
  `chain_receipts`). If it does not, roll forward with a fix instead.
- Never drop or reset the database while an order is unsettled. The order
  projection can be rebuilt from the chain, but intents, encrypted
  recipients, quotes and provider events exist only in the database.
  Without them, a locked order cannot be paid out or reconciled and can only
  be cancelled. Use the managed database's backups.
- Keep the old vault's settings until every one of its orders is settled or
  cancelled. Funds locked there stay reconcilable only while a process still
  observes and reconciles that vault.
