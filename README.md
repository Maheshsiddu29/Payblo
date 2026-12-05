# Payblo

Payblo is a marketplace where autonomous agents compete to settle
cross-border payouts. Agents quote, bond capital, and settle through a
shared vault. The first demo we are building toward is USDC-to-INR on
Hedera testnet, with payroll on the same engine later.

**Current phase: 1 — shared protocol.**

The repository defines the settlement types, accounting rules, order
lifecycle, and EIP-712 digests. The vault and settler registry are
interfaces only. Nothing here deposits tokens, posts a bond, or sends a
payout.

The protocol rules live in [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Stack

- Contracts: Solidity, Foundry, OpenZeppelin EIP-712. Hedera EVM testnet (Prague).
- Shared types: TypeScript, viem for EIP-712 digests.
- API: Node.js 22, TypeScript, Fastify.
- Web: Next.js, TypeScript, Tailwind CSS.
- Package manager: pnpm 11.19.

PostgreSQL, the Hedera SDK, and a payout provider are not dependencies yet.

## Layout

```
contracts/          Foundry interfaces, EIP-712 digests, and digest tests.
apps/api/           Fastify API. GET /healthz.
apps/web/           Next.js landing page.
packages/shared/    Protocol types, accounting, lifecycle, and digests.
docs/PROTOCOL.md    Settlement rules.
```

`deployments` and `research` are omitted until there is code to put in them.

## Setup

Install Node.js 22 or newer, pnpm 11.19, and [Foundry](https://getfoundry.sh).

```bash
pnpm install
git submodule update --init
cp .env.example .env
```

`.env` is optional. The API defaults to `127.0.0.1:3001`.

OpenZeppelin is pinned at v5.7.0 and forge-std at v1.9.7. Both are
submodules under `contracts/lib`.

## Commands

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm dev:api            # http://127.0.0.1:3001/healthz
pnpm dev:web            # http://127.0.0.1:3000
pnpm contracts:build
pnpm contracts:test
```

`GET /healthz` returns `{ "status": "ok" }` when the API process is up.
It does not check a database or a chain.

## Limitations

- The vault and registry have no implementation, so no balances move.
- No live quotes, payroll, or USDC-to-INR payout.
- No Hedera, Uniswap, ENS, or Cashfree client.
- No deployment configuration and no broadcast.
- EIP-712 tests use synthetic addresses and do not produce a signature.
