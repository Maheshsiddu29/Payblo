# Payblo

Payblo is a marketplace where autonomous agents compete to settle
cross-border payouts. A customer locks a bounded budget in a shared on-chain
vault. A settler agent wins the order with a signed quote and bonds capital
against it. The payout goes out through a payment provider, and the vault
releases funds only after a verified result. The first demo is USDC to INR on
Hedera testnet with Cashfree sandbox payouts. Payroll uses the same engine
later.

Testnet only. No real rupees move.

## Status

| Piece | State |
| --- | --- |
| Vault and settler registry ([contracts/src](contracts/src)) | Built and tested (60 Foundry tests). Not audited. Hedera testnet deployment prepared as a dry run; not broadcast yet. |
| API, persistence and worker ([apps/api](apps/api)) | Built and tested. Runs the full lifecycle end to end on a local chain ([INT01 suite](apps/api/test/e2e/settlement.test.ts)). |
| Chain observer and HCS publisher | Built and tested. No HCS topic configured yet. |
| Cashfree payouts | Sandbox client and a labeled simulator. Not run against the live sandbox yet. |
| Uniswap and SaucerSwap swaps (EX05) | Quote, policy, send and receipt checks built. Live quotes read from Sepolia and Hedera testnet. No testnet swap sent yet. |
| Web app ([apps/web](apps/web)) | `/pay`, wallet lock, order timeline. Not hosted yet. |
| Settler auction, AI strategies, ENS (Sai's tasks) | Not in this repository yet. Until the auction lands, an order waits in LOCKED until a quote is assigned. |

[docs/EVIDENCE.md](docs/EVIDENCE.md) lists what has been verified, with
test results and receipts. A pending item is marked pending, never filled in.

## How it works

1. The customer creates a payout intent (`POST /intents`): budget, fee cap,
   minimum INR, deadline. The recipient's UPI id is encrypted at rest. Only a
   commitment to it goes on chain.
2. The customer locks the budget in `SettlementVault` from their own wallet
   (`createAndLockOrder`).
3. A registered, active settler signs an EIP-712 quote. The coordinator
   relays it (`POST /quotes/assign`), and the vault checks the signature,
   budget, fee cap, minimum INR and expiry, and reserves the settler's bond.
4. The worker binds the provider reference on chain, then submits the payout.
   It never submits before the bind.
5. The worker reads the provider's status. PENDING and UNKNOWN keep the funds
   locked. Only a final status is attested, by a key separate from the
   coordinator, and relayed to the vault.
6. On verified success the settler receives principal plus fee and the unused
   budget returns to the customer. On verified failure the bond is released,
   and the order can be reopened for a new attempt or cancelled.

The economic model, roles and invariants are in
[docs/PROTOCOL.md](docs/PROTOCOL.md).

## Sponsor integrations

| Sponsor | Code | Evidence |
| --- | --- | --- |
| Hedera | Vault targets Hedera EVM testnet ([Deploy.s.sol](contracts/script/Deploy.s.sol)). HCS receipt publisher ([hcs.ts](apps/api/src/chain/hcs.ts)). SaucerSwap adapter ([saucerswap.ts](apps/api/src/dex/saucerswap.ts)). | Pending: see EVIDENCE.md |
| Uniswap | Uniswap v3 on Sepolia ([uniswap.ts](apps/api/src/dex/uniswap.ts)), bounded execution ([execute.ts](apps/api/src/dex/execute.ts), [swap-cli.ts](apps/api/src/dex/swap-cli.ts)). | Pending: see EVIDENCE.md. Feedback: [docs/FEEDBACK.md](docs/FEEDBACK.md) |
| Cashfree | Payout client, simulator and webhook check ([cashfree.ts](apps/api/src/providers/cashfree.ts)). | Pending |

## Stack

- Contracts: Solidity, Foundry, OpenZeppelin. Hedera EVM testnet (Prague).
- API: Node.js 22+, TypeScript, Fastify, PostgreSQL, viem, Hedera SDK.
- Web: Next.js, TypeScript, Tailwind CSS.
- Package manager: pnpm 11.19.

## Layout

```
contracts/          Vault, settler registry, EIP-712 digests, Foundry tests, deploy script.
apps/api/           API, job worker, chain observer, payouts, HCS, DEX adapters.
apps/web/           /pay, wallet lock and order timeline.
packages/shared/    Protocol types, accounting, lifecycle and digests.
docs/               PROTOCOL, DEPLOYMENT, EVIDENCE, FEEDBACK.
```

## Setup

Install Node.js 22 or newer, pnpm 11.19, PostgreSQL and
[Foundry](https://getfoundry.sh).

```bash
pnpm install
git submodule update --init
cp .env.example .env      # placeholders only; see the comments in it
```

## Commands

```bash
pnpm typecheck
pnpm test                          # API tests need TEST_DATABASE_URL
pnpm --filter @payblo/api test:e2e # INT01 on a local Anvil chain; needs TEST_DATABASE_URL and anvil
pnpm build
pnpm dev:api                       # http://127.0.0.1:3001/healthz
pnpm dev:web                       # http://127.0.0.1:3000
pnpm contracts:test
pnpm --filter @payblo/api swap -- --venue uniswap-sepolia ...   # EX05 dry-run plan; see DEPLOYMENT.md
```

Deployment, hosting and live runs: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Limitations

- The contracts are tested, not audited. The coordinator and attestor are
  trusted roles, and in this demo the attestor key runs in the API process.
- Nothing is deployed or hosted yet, and no testnet transaction has been
  sent.
- The Cashfree simulator is labeled as such everywhere it appears. The
  sandbox client has not been run against the live sandbox.
- The settler auction, AI strategies and ENS verification are not in this
  repository yet.
- Fee-on-transfer tokens are rejected.
