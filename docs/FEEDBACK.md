# Uniswap feedback

Draft for the Uniswap feedback form. Review it, edit it in your own words,
and submit it yourselves.

These points come from building the Uniswap v3 adapter for Sepolia
([uniswap.ts](../apps/api/src/dex/uniswap.ts)) and its bounded execution
([execute.ts](../apps/api/src/dex/execute.ts)), reading live quotes from
Sepolia, and rehearsing a swap on a local fork. At the time of writing, no
swap had been sent on Sepolia. Update this once one has.

The code was written with help from an AI coding assistant (Claude Code). The
team reviewed it.

## What worked well

- The official deployments page lists per-chain addresses, and every Sepolia
  address we used had bytecode where the page said it would.
- QuoterV2 gave quotes that matched the fork rehearsal's actual output
  exactly (46.799827 USDC for 0.001 WETH), which made a tight slippage floor
  practical.
- The factory's `getPool` plus the pool's `liquidity()` gave a cheap,
  reliable way to check that a route exists before quoting it.

## Friction

1. **SwapRouter02's `exactInputSingle` has no deadline.** The original
   SwapRouter carried `deadline` in its params, but SwapRouter02 does not. The
   expiry has to be enforced by wrapping the call in
   `multicall(uint256 deadline, bytes[])`. If you miss that, a transaction left
   in the mempool can execute at any later price. A note on the
   `exactInputSingle` reference page would have saved time.
2. **QuoterV2 is not a view function.** It is declared `nonpayable` and works
   by reverting internally, so typed clients refuse it as a read. It has to be
   called through `eth_call` (in viem, `simulateContract`). The docs mention
   this, but it is easy to trip over.
3. **UniversalRouter versus SwapRouter02.** The docs recommend
   UniversalRouter, but a single bounded swap through it needs Permit2 and
   command encoding. We used SwapRouter02 because it is not deprecated and has
   a smaller surface. Clear guidance on when SwapRouter02 is still fine would
   help.
4. **Finding liquid testnet pairs.** There is no list of Sepolia pools with
   real liquidity. We had to call the factory for each fee tier to find a
   usable WETH/USDC pool (0.05% and 0.30% both exist).
5. **Terse revert reasons.** A gas estimate without a balance or allowance
   fails with `STF`. It means the token transfer failed, but you have to look
   up the abbreviation to know that.
6. **Forks diverge.** SaucerSwap's Hedera router uses the original
   SwapRouter interface, with the deadline in the struct, not SwapRouter02's.
   Code written for one does not encode for the other. This is not Uniswap's
   doing, but a short "interface by router version" table would help anyone
   integrating forks.
