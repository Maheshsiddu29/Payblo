# Submission kit (SUB01)

Internal checklist for the team. Remove it, or move it out of the public
repository, before the final push if you would rather judges not see it.

Deadline from the plan: Sunday 6 Dec, 9:00 AM PST. Target submission
7:30 AM PST. The team records the video, pushes reviewed code and submits the
forms. None of that is done for you.

## What can be shown today, and what is missing

| Video segment (plan timing) | Ready? |
| --- | --- |
| 0:00 Problem | Yes: narration only. |
| 0:20 Live ENS | **No.** ENS verification is not in this repository (Sai, AI06 and OPT01). |
| 0:45 Uniswap | **Partly.** Live Sepolia quote and dry-run plan work today. A real swap needs a funded demo wallet and approval (see DEPLOYMENT.md, EX05). |
| 1:15 Auction and lock | **Partly.** Lock from `/pay` works once the vault is deployed. The auction is not built (Sai, AI03); without it a quote must be assigned through `POST /quotes/assign`. |
| 1:55 Safe failure recovery | **Code ready.** Verified failure, reopen and second attempt pass end to end on a local chain (INT01). On testnet it needs the deployed vault. |
| 2:40 Hedera DeFi and HCS | **Partly.** Live SaucerSwap quote works. A swap needs a token-associated, funded account and an AI05 decision; HCS needs a topic. |
| 3:10 Permissions | Optional; not built. |
| 3:30 Evidence and live URL | **No** live URL yet (EX06 hosting). EVIDENCE.md exists, with pending rows. |

If time runs short, the honest fallback is:
- record the end-to-end flow on testnet with the Cashfree simulator, saying
  on screen that it is simulated
- show the INT01 failure and recovery run
- show the live Uniswap and SaucerSwap quotes
- say plainly which sponsor actions are pending

Do not show a fork or a local-chain transaction as a testnet receipt.

## Critical path to a full demo

1. EX01: fund the deployer and deploy the vault to Hedera testnet (approval
   needed).
2. Configure the API (`.env`): vault, coordinator and attestor keys,
   `CASHFREE_MODE`, HCS. Restart it. Register, bond and activate a settler.
3. Run one order end to end from `/pay`. Then run one failure and recovery.
4. EX05: one approved Uniswap Sepolia swap and one SaucerSwap swap.
5. EX06: host the API and web app, then check the public URL in a private
   window on desktop and mobile.
6. Fill in EVIDENCE.md with the real links. Merge PRs #4–#6 and the follow-up.

## Submission checklist

- [ ] Repository public, reviewed code pushed by the team, no secrets (`git
      grep` for keys, `.env` not tracked)
- [ ] README status table matches reality
- [ ] EVIDENCE.md: every link opens, and pending rows say pending
- [ ] Working URL checked without logging in, on desktop and mobile
- [ ] Video 2 to 4 minutes (Hedera track: 5 minutes at most), showing only
      what really happened
- [ ] FEEDBACK.md reviewed and the Uniswap feedback form submitted
- [ ] Hackathon form submitted for eligible tracks only, and the
      confirmation saved

## Draft description

> Payblo is a marketplace where autonomous settler agents compete to pay
> out cross-border transfers. A customer locks a bounded USDC budget in a
> shared vault on Hedera testnet. A settler wins the order with a signed
> EIP-712 quote and bonds capital against it. The payout goes out through
> Cashfree, and the vault releases funds only after a separate attestor
> verifies the result. Unknown outcomes keep funds locked. Verified failures
> release the bond and let the order be retried or cancelled. Nothing is
> ever paid twice. Receipts are published to Hedera Consensus Service.

Before using this, edit it to match what the video actually shows.

## Sponsor notes (draft)

- **Hedera:** settlement contracts on the Hedera EVM, receipts on HCS, and a
  SaucerSwap swap chosen by the agent. Claim only the parts with receipts.
- **Uniswap:** bounded v3 swaps on Sepolia. The policy is re-checked at send
  time, and the receipt is verified against before and after balances. The
  feedback is in FEEDBACK.md.
- **Cashfree:** sandbox payout client with a labeled simulator. Say which one
  the demo used.
