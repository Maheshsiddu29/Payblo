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

## Live runs

Every step below spends testnet funds or publishes something. Run the dry
run, get the team's approval for the exact amounts it prints, and only then
send. Record each result in [EVIDENCE.md](EVIDENCE.md).

### Settler setup (once per settler)

On the deployed registry, the settler account calls
`registerAgent(agentId, ensNamehash, account)`. It then approves the
registry for the bond and calls `depositBond(amount)`, then
`setActive(true)`. Without `setActive(true)`, every assignment reverts with
`SettlerInactive`. The INT01 suite found this. Bond needed per order equals
the quote's `principalUsdc`.

### EX05 swaps

The swap command prints a dry-run plan by default and signs nothing:

```bash
cd apps/api
SEPOLIA_RPC_URL=... node src/dex/swap-cli.ts --venue uniswap-sepolia \
  --token-in 0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14 \
  --token-out 0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238 \
  --amount-in 1000000000000000 --max-amount-in 1000000000000000 \
  --fee-tier 500 --max-slippage-bps 100 --payer <demo wallet>
```

That example is 0.001 WETH to Sepolia USDC through the 0.05% pool. The plan
shows:
- the live quote, the pool and its liquidity
- the floor (`amountOutMin`)
- the payer's balance and allowance
- the gas estimate and the exact calldata

To send:

1. Give the demo wallet the input token. On Sepolia, `deposit()` on WETH
   wraps ETH. Approve the router (`0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E`)
   for exactly `amount-in`.
2. Rerun until `readyToSend` is true, then get approval for the printed
   amounts.
3. Rerun with `--broadcast --amount-out-min <approved floor>` and
   `SWAP_PRIVATE_KEY` set for the payer. The command re-quotes and re-checks
   everything, sends once, and verifies the balance changes against the plan.
   It writes `deployments/evidence/swap-<venue>-<txHash>.json`.

If the command reports `Swap NOT verified`, do not resend. Read the evidence
file and the explorer first.

For Hedera, use `--venue saucerswap-hedera` and `HEDERA_TESTNET_RPC_URL`
(for example `https://testnet.hashio.io/api`). The tested pair is WHBAR token
`0x0000000000000000000000000000000000003ad2` to SAUCE
`0x0000000000000000000000000000000000120f46` at `--fee-tier 3000`. On Hedera
the payer must **associate** both HTS tokens with its account before the
swap. Otherwise the swap fails with `TOKEN_NOT_ASSOCIATED_TO_ACCOUNT`. Pass
`--decision-ref <id>` to tie the swap to the AI05 decision that chose it.

### INT01 on testnet

The local suite (`pnpm --filter @payblo/api test:e2e`) runs the same steps
against Anvil. On testnet, after EX01 and with the API configured:

1. Create an intent and lock it from `/pay` with the owner wallet.
2. Assign a signed settler quote (the auction, or `POST /quotes/assign`).
3. Watch `/orders/<id>` through the payout, the attestation and SETTLED.
4. For the failure path, use a recipient that fails in the provider (the
   simulator fails any UPI id starting with `fail`). Check for a verified
   failure, then reopen the order (`reopenOrder`) and settle a second
   attempt.
5. Record every transaction link and the final balances.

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
