import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { ProtocolError } from "@payblo/shared";
import { SwapNotVerifiedError, executeSwap, swapEvidenceToJson } from "../src/dex/execute.ts";
import { type SwapQuote, SwapVenue, minimumAmountOut } from "../src/dex/policy.ts";
import { SEPOLIA_CHAIN_ID, UNISWAP_SEPOLIA, prepareSepoliaSwap, sepoliaSwapPolicy } from "../src/dex/uniswap.ts";

// Real Sepolia addresses used only as distinct values, as in dex.test.ts.
const TOKEN_IN = UNISWAP_SEPOLIA.weth9;
const TOKEN_OUT = UNISWAP_SEPOLIA.factory;
const PAYER = UNISWAP_SEPOLIA.nonfungiblePositionManager;
const NOW_MS = 1_765_000_000_000;
const TX_HASH = `0x${"ab".repeat(32)}` as const;

/** One chain's balances and what a send does to them. */
type FakeChain = {
  chainId: bigint;
  allowance: bigint;
  balanceIn: bigint;
  balanceOut: bigint;
  /** Applied when the transaction is sent: the swap's real effect. */
  onSend: (state: FakeChain) => void;
  status: "success" | "reverted";
  sent: number;
};

/**
 * Builds a fake chain with a fake public client and wallet over it. Reads
 * answer from the state; a send applies onSend and returns a fixed hash.
 *
 * Inputs:
 *   overrides - State to replace.
 *
 * Returns:
 *   The state and both clients.
 *
 * Errors: None.
 */
function fakeChain(overrides: Partial<FakeChain> = {}): {
  state: FakeChain;
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
} {
  const state: FakeChain = {
    chainId: SEPOLIA_CHAIN_ID,
    allowance: 1_000_000n,
    balanceIn: 5_000_000n,
    balanceOut: 0n,
    onSend: (s) => {
      s.balanceIn -= 1_000_000n;
      s.balanceOut += 2_000_000n;
    },
    status: "success",
    sent: 0,
    ...overrides,
  };
  const publicClient = {
    getChainId: async () => Number(state.chainId),
    readContract: async (args: { address: string; functionName: string }) => {
      if (args.functionName === "allowance") return state.allowance;
      if (args.functionName === "balanceOf") {
        return args.address.toLowerCase() === TOKEN_IN ? state.balanceIn : state.balanceOut;
      }
      throw new Error(`unexpected read ${args.functionName}`);
    },
    waitForTransactionReceipt: async () => ({
      status: state.status,
      blockNumber: 7n,
      gasUsed: 100_000n,
      to: UNISWAP_SEPOLIA.swapRouter02,
    }),
  } as unknown as PublicClient;
  const walletClient = {
    account: { address: PAYER },
    sendTransaction: async () => {
      state.sent += 1;
      state.onSend(state);
      return TX_HASH;
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  return { state, publicClient, walletClient };
}

/**
 * A quote of 1,000,000 in for 2,000,000 out, read at NOW_MS.
 *
 * Inputs:
 *   overrides - Fields to replace.
 *
 * Returns:
 *   The quote.
 *
 * Errors: None.
 */
function quote(overrides: Partial<SwapQuote> = {}): SwapQuote {
  return {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA,
    chainId: SEPOLIA_CHAIN_ID,
    tokenIn: TOKEN_IN,
    tokenOut: TOKEN_OUT,
    amountIn: 1_000_000n,
    amountOut: 2_000_000n,
    feeTier: 3000,
    quoter: UNISWAP_SEPOLIA.quoterV2,
    router: UNISWAP_SEPOLIA.swapRouter02,
    quotedAtMs: NOW_MS,
    gasEstimate: 120_000n,
    ...overrides,
  };
}

const POLICY = sepoliaSwapPolicy({
  allowedTokensIn: [TOKEN_IN],
  allowedTokensOut: [TOKEN_OUT],
  maxAmountIn: 1_000_000n,
  maxDailyAmountIn: 1_000_000n,
  maxSlippageBps: 100n,
  recipient: PAYER,
  quoteMaxAgeMs: 60_000,
});

/**
 * Runs executeSwap on a fake chain with the given quote and clock.
 *
 * Inputs:
 *   chain - Fake chain from fakeChain.
 *   options.quote - Quote to bind. Defaults to quote().
 *   options.nowMs - Clock at send time. Defaults to five seconds after the quote.
 *
 * Returns:
 *   executeSwap's promise.
 *
 * Errors: Whatever executeSwap raises.
 */
function run(
  chain: ReturnType<typeof fakeChain>,
  options: { quote?: SwapQuote; nowMs?: number } = {},
): ReturnType<typeof executeSwap> {
  const bound = options.quote ?? quote();
  const nowMs = options.nowMs ?? NOW_MS + 5_000;
  return executeSwap({
    publicClient: chain.publicClient,
    walletClient: chain.walletClient,
    request: {
      quote: bound,
      amountOutMin: minimumAmountOut(bound.amountOut, 100n),
      recipient: PAYER,
      deadlineSeconds: BigInt(Math.floor(nowMs / 1000) + 600),
    },
    policy: POLICY,
    spentTodayIn: 0n,
    prepare: prepareSepoliaSwap,
    nowMs: () => nowMs,
  });
}

/**
 * Asserts a promise rejects with a ProtocolError of one code.
 *
 * Inputs:
 *   promise - The call under test.
 *   code - Expected ProtocolError code.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If it resolves or rejects with anything else.
 */
async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof ProtocolError && error.code === code);
}

describe("executeSwap", () => {
  it("sends once and records balance deltas that match the plan", async () => {
    const chain = fakeChain();
    const evidence = await run(chain);
    assert.equal(chain.state.sent, 1);
    assert.equal(evidence.txHash, TX_HASH);
    assert.equal(evidence.observedAmountIn, 1_000_000n);
    assert.equal(evidence.observedAmountOut, 2_000_000n);
    assert.equal(evidence.plan.amountOutMin, 1_980_000n);
    assert.equal(swapEvidenceToJson(evidence).observedAmountOut, "2000000");
  });

  it("refuses an endpoint on another chain without sending", async () => {
    const chain = fakeChain({ chainId: 296n });
    await rejectsWithCode(run(chain), "INVALID_POLICY");
    assert.equal(chain.state.sent, 0);
  });

  it("refuses a quote that went stale between approval and send, without sending", async () => {
    const chain = fakeChain();
    await rejectsWithCode(run(chain, { nowMs: NOW_MS + 61_000 }), "INVALID_POLICY");
    assert.equal(chain.state.sent, 0);
  });

  it("refuses when the router allowance does not cover the input, without sending", async () => {
    const chain = fakeChain({ allowance: 999_999n });
    await rejectsWithCode(run(chain), "INSUFFICIENT_FUNDS");
    assert.equal(chain.state.sent, 0);
  });

  it("refuses when the payer's balance does not cover the input, without sending", async () => {
    const chain = fakeChain({ balanceIn: 999_999n });
    await rejectsWithCode(run(chain), "INSUFFICIENT_FUNDS");
    assert.equal(chain.state.sent, 0);
  });

  it("refuses an input above the single-swap ceiling, without sending", async () => {
    const chain = fakeChain();
    await rejectsWithCode(run(chain, { quote: quote({ amountIn: 1_000_001n }) }), "BUDGET_EXCEEDED");
    assert.equal(chain.state.sent, 0);
  });

  it("reports a reverted swap with its hash and does not send again", async () => {
    const chain = fakeChain({ status: "reverted", onSend: () => {} });
    await assert.rejects(run(chain), (error: unknown) => {
      assert.ok(error instanceof SwapNotVerifiedError);
      assert.equal(error.evidence.txHash, TX_HASH);
      assert.match(error.message, /reverted/);
      return true;
    });
    assert.equal(chain.state.sent, 1);
  });

  it("reports a mined swap that delivered less than the floor as not verified", async () => {
    const chain = fakeChain({
      onSend: (s) => {
        s.balanceIn -= 1_000_000n;
        s.balanceOut += 1_979_999n;
      },
    });
    await assert.rejects(run(chain), (error: unknown) => {
      assert.ok(error instanceof SwapNotVerifiedError);
      assert.equal(error.evidence.observedAmountOut, 1_979_999n);
      return true;
    });
    assert.equal(chain.state.sent, 1);
  });

  it("reports a mined swap that spent more input than planned as not verified", async () => {
    const chain = fakeChain({
      onSend: (s) => {
        s.balanceIn -= 1_000_001n;
        s.balanceOut += 2_000_000n;
      },
    });
    await assert.rejects(run(chain), SwapNotVerifiedError);
  });
});
