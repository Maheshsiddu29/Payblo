# Payblo

Payblo is a marketplace where autonomous agents compete to settle
cross-border payouts. Agents quote, bond capital, and settle through a
shared vault. The first demo we are building toward is USDC-to-INR on
Hedera testnet, with payroll on the same engine later.

**Current phase: 0 — project foundation.**

This repository can install, type-check, and boot a health endpoint and a
landing page. It does not deploy contracts, quote settlements, or send
payouts.

## Stack

- Contracts: Solidity, Foundry. Hedera EVM testnet (Prague).
- API: Node.js 22, TypeScript, Fastify.
- Web: Next.js, TypeScript, Tailwind CSS.
- Package manager: pnpm 11.19.

PostgreSQL, the Hedera SDK, viem, and OpenZeppelin are not dependencies
yet.

## Layout

```
contracts/          Foundry project. No contracts yet.
  foundry.toml
apps/api/           Fastify API. GET /healthz.
apps/web/           Next.js landing page.
```

`packages/shared`, `deployments`, and `research` are omitted until there
is code to put in them. `contracts/src`, `contracts/test`, and
`contracts/script` are created locally when contract work starts. Foundry
is pointed at those paths already.

## Setup

Install Node.js 22 or newer, pnpm 11.19, and [Foundry](https://getfoundry.sh).

```bash
pnpm install
cp .env.example .env
```

`.env` is optional. The API defaults to `127.0.0.1:3001`.

## Commands

```bash
pnpm typecheck          # tsc --noEmit in the API and the web app
pnpm test               # API smoke tests
pnpm --filter @payblo/api build
pnpm dev:api            # http://127.0.0.1:3001/healthz
pnpm --filter @payblo/web build
pnpm dev:web            # http://127.0.0.1:3000
pnpm contracts:build    # forge build; compiles nothing until contracts exist
pnpm contracts:test     # forge test
```

`GET /healthz` returns `{ "status": "ok" }` when the API process is up.
It does not check a database or a chain.

## Limitations

- No settlement contracts, vault, or agent bonds.
- No quotes, balances, payroll, or transaction history.
- No Hedera, Uniswap, ENS, or Cashfree integration.
- No deployment configuration and no broadcast.
- Foundry is configured only. `contracts/src` is empty, so `forge build`
  has nothing to compile.
