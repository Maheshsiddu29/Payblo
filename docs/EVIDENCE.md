# Evidence

What has been verified, and how. Every entry is a test result, a read from a
public network, or a transaction receipt. An item that has not happened is
marked **Pending**. Nothing here is filled in ahead of time.

Recorded 2026-12-06 on branch `feat/ux01-ex06-web-hosting` at commit
`d90cac8` plus the EX05, INT01 and REL01 changes in the same branch. Rerun
the commands on the release commit and update this file.

## Test results

| Suite | Command | Result |
| --- | --- | --- |
| Contracts (unit, fuzz, invariant, deploy) | `pnpm contracts:test` | 60 passed, 0 failed |
| API (unit and PostgreSQL-backed) | `pnpm --filter @payblo/api test` | 239 passed, 0 failed |
| Shared protocol package | `pnpm --filter @payblo/shared test` | 19 passed, 0 failed |
| INT01 end to end on a local chain | `pnpm --filter @payblo/api test:e2e` | 5 passed, 0 failed, three consecutive runs |
| Typecheck and build, all packages | `pnpm typecheck && pnpm build` | Passed |

### What INT01 covers

[apps/api/test/e2e/settlement.test.ts](../apps/api/test/e2e/settlement.test.ts)
starts its own Anvil chain (chain id 31337), deploys the real
`SettlerRegistry` and `SettlementVault`, and drives the real API routes, job
handlers and worker against PostgreSQL. Only the payout provider is the
labeled simulator. Chain id 31337 is a local chain: these results show the
code works end to end, not that a testnet run happened.

- **Happy path:** intent → lock from the customer's wallet → signed quote
  assigned → reference bound on chain → payout → attested → released. The
  settler receives exactly principal plus fee. The customer gets back the
  unused budget. Exactly one payout is submitted.
- **Verified failure and a second attempt:** attempt 1 fails at the provider
  and is recorded as a verified failure while the funds stay locked. The
  order is reopened, attempt 2 settles, and the customer is debited once.
- **Crash after the provider accepted:** the job is quarantined
  (`NEEDS_RECONCILIATION`), never resubmitted. Reconciliation reads the real
  status and settles it once.
- **Unknown status:** the order stays PAYING, the customer's funds stay
  locked, the settler is not paid, and nothing is resubmitted.

### Defect INT01 found and fixed

`POST /quotes/assign` queues the payout job as soon as the assignment
confirms. The job checked the API's database copy of the order, which
usually still said LOCKED because the chain observer had not run yet. The
job then ended as done and the payout never started. Both payout handlers
now check the vault's own state, and a unit test covers the race
([payout-handlers.test.ts](../apps/api/test/payout-handlers.test.ts), "starts
the payout when the vault shows ASSIGNED before the observer has recorded
it").

## Reads from public testnets

These are `eth_call` reads. No transaction was sent and nothing was signed.

| What | Network | Result (2026-12-06) |
| --- | --- | --- |
| Uniswap v3 quote, 0.001 WETH → USDC, 0.05% tier | Sepolia (11155111) | 46.799827 USDC. Pool `0x3289680dd4d6c10bb19b899729cda5eef58aeff1` has liquidity |
| Uniswap v3 quote, same pair, 0.30% tier | Sepolia | 46.682389 USDC. Pool `0x6ce0896eae6d4bd668fde41bb784548fb8f59b50` |
| SaucerSwap V2 quote, 1 WHBAR → SAUCE, 0.30% tier | Hedera testnet (296) | 52.191573 SAUCE |
| SaucerSwap V2 quote, same pair, 0.15% tier | Hedera testnet | Quoter reverted: no usable pool at that tier |

### Swap rehearsal on a local fork (not a Sepolia transaction)

The EX05 send path was rehearsed against a local Anvil fork of Sepolia, which
runs the real Uniswap contracts and state locally. 0.001 WETH was swapped for
46.799827 USDC through the 0.05% pool. The balance changes matched the plan,
and the receipt check passed. In the same rehearsal the command refused:
- a floor more than the allowed 1% below the quote
- a floor above the quote
- a key that did not belong to the payer
- a broadcast without an approved floor
- an endpoint on the wrong chain

This happened on a local fork, so it has no public transaction hash and is
not sponsor evidence.

## Sponsor and live evidence

| Item | Status |
| --- | --- |
| Vault and registry deployed to Hedera testnet (EX01) | **Pending.** Dry run only: `contracts/broadcast/Deploy.s.sol/296/dry-run`. |
| Uniswap swap on Sepolia (EX05) | **Pending.** Needs a funded demo wallet and approval. |
| SaucerSwap swap on Hedera testnet, tied to an AI decision (EX05, AI05) | **Pending.** Needs a funded, token-associated Hedera account, the AI05 decision, and approval. |
| HCS topic and published receipts (EX02) | **Pending.** Needs an operator account and topic. |
| Cashfree sandbox payout (EX04) | **Pending.** Needs sandbox credentials. The simulator is available and labeled. |
| End-to-end testnet order (INT01 live) | **Pending.** Needs the items above. |
| ENS records, settler auction, AI decisions | Not in this repository yet (Sai's tasks). |
| Hosted app URL (EX06) | **Pending.** |

[DEPLOYMENT.md](DEPLOYMENT.md) has the steps for each pending row. When one
lands, record here:
- the transaction or topic link
- the exact amounts, with before and after balances for swaps
- the mode: sandbox or simulator
- the commit it ran from

Swap evidence files are written by the swap command to `deployments/evidence/`.
