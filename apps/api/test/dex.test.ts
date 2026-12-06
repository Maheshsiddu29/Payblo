import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { decodeFunctionData, encodeFunctionData } from "viem";
import type { Address } from "@payblo/shared";
import { ProtocolError } from "@payblo/shared";
import {
  type SwapPolicy,
  type SwapQuote,
  type SwapRequest,
  SwapVenue,
  assertAllowanceCovers,
  assertReceiptMatchesPlan,
  assertSwapAllowed,
  minimumAmountOut,
  slippageBpsOf,
} from "../src/dex/policy.ts";
import {
  SEPOLIA_CHAIN_ID,
  UNISWAP_FEE_TIERS,
  UNISWAP_SEPOLIA,
  prepareSepoliaSwap,
  sepoliaSwapPolicy,
} from "../src/dex/uniswap.ts";
import {
  HEDERA_TESTNET_CHAIN_ID,
  SAUCERSWAP_TESTNET,
  hederaSwapPolicy,
  prepareHederaSwap,
} from "../src/dex/saucerswap.ts";
import { createVerifiedClient, readTokenFacts } from "../src/dex/client.ts";

/**
 * Asserts a call throws a ProtocolError carrying an expected code.
 *
 * Inputs:
 *   run - The call under test.
 *   code - The ProtocolCode the failure must report.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If nothing threw, the error was not a ProtocolError, or
 *   its code differed.
 */
function assertProtocolCode(run: () => unknown, code: string): void {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof ProtocolError, `Expected ProtocolError, got ${String(error)}`);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`Expected ProtocolError ${code}, but nothing threw`);
}

// Real, verified addresses used only as distinct values. The policy compares
// exact bytes and does not care what a token does, so no address here is
// invented. Sepolia: WETH9 and the Uniswap factory. Hedera: WHBAR and the
// quoter.
const TOKEN_A_SEPOLIA = UNISWAP_SEPOLIA.weth9;
const TOKEN_B_SEPOLIA = UNISWAP_SEPOLIA.factory;
const PAYER = UNISWAP_SEPOLIA.nonfungiblePositionManager;

const NOW_MS = 1_765_000_000_000;
const NOW_SECONDS = 1_765_000_000n;

/**
 * Builds a Sepolia quote with sane defaults that individual tests override.
 *
 * Inputs:
 *   overrides - Fields to replace on the default quote.
 *
 * Returns:
 *   A SwapQuote for the Uniswap Sepolia venue.
 *
 * Errors:
 *   None.
 */
function sepoliaQuote(overrides: Partial<SwapQuote> = {}): SwapQuote {
  return {
    venue: SwapVenue.UNISWAP_V3_SEPOLIA,
    chainId: SEPOLIA_CHAIN_ID,
    tokenIn: TOKEN_A_SEPOLIA,
    tokenOut: TOKEN_B_SEPOLIA,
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

/**
 * Builds the policy those quotes satisfy, with wide-open bounds by default.
 *
 * Inputs:
 *   overrides - Fields to replace on the default policy.
 *
 * Returns:
 *   A SwapPolicy for the Uniswap Sepolia venue.
 *
 * Errors:
 *   None.
 */
function sepoliaPolicy(overrides: Partial<SwapPolicy> = {}): SwapPolicy {
  return {
    ...sepoliaSwapPolicy({
      allowedTokensIn: [TOKEN_A_SEPOLIA],
      allowedTokensOut: [TOKEN_B_SEPOLIA],
      maxAmountIn: 10_000_000n,
      maxDailyAmountIn: 50_000_000n,
      maxSlippageBps: 100n,
      recipient: PAYER,
      quoteMaxAgeMs: 30_000,
    }),
    ...overrides,
  };
}

/**
 * Builds a request bound to a quote, defaulting to a 1 percent floor.
 *
 * Inputs:
 *   quote - The quote the request is bound to.
 *   overrides - Fields to replace on the default request.
 *
 * Returns:
 *   A SwapRequest.
 *
 * Errors:
 *   None.
 */
function requestFor(quote: SwapQuote, overrides: Partial<SwapRequest> = {}): SwapRequest {
  return {
    quote,
    amountOutMin: minimumAmountOut(quote.amountOut, 100n),
    recipient: PAYER,
    deadlineSeconds: NOW_SECONDS + 600n,
    ...overrides,
  };
}

describe("swap arithmetic", () => {
  it("rounds the output floor up so it never tolerates more loss than the bps", () => {
    // 1 percent of 999 leaves 989.01. Rounding down to 989 would tolerate a
    // loss of 10 on 999, which is 101 bps, above the 100 bps authorized.
    assert.equal(minimumAmountOut(999n, 100n), 990n);
    assert.ok(slippageBpsOf(999n, 990n) <= 100n);
  });

  it("returns the full quote when slippage is zero", () => {
    assert.equal(minimumAmountOut(999n, 0n), 999n);
  });

  it("returns zero when slippage is the whole amount", () => {
    assert.equal(minimumAmountOut(999n, 10_000n), 0n);
  });

  it("rejects slippage above 100 percent", () => {
    assertProtocolCode(() => minimumAmountOut(999n, 10_001n), "AMOUNT_OVERFLOW");
  });

  it("rejects a negative quoted output", () => {
    assertProtocolCode(() => minimumAmountOut(-1n, 100n), "AMOUNT_NEGATIVE");
  });

  it("rounds reported slippage up so it is never flattered", () => {
    // Shortfall of 1 on 999 is 0.01 bps short of 11 bps. Reporting 10 would
    // let a swap slip past a 10 bps policy ceiling.
    assert.equal(slippageBpsOf(999n, 998n), 11n);
  });

  it("reports zero slippage when the floor meets or beats the quote", () => {
    assert.equal(slippageBpsOf(1_000n, 1_000n), 0n);
    assert.equal(slippageBpsOf(1_000n, 1_200n), 0n);
  });

  it("rejects measuring slippage against a non-positive quote", () => {
    assertProtocolCode(() => slippageBpsOf(0n, 1n), "BUDGET_EXCEEDED");
  });

  it("round-trips: a floor built at N bps never reports more than N bps", () => {
    // The two functions round opposite ways on purpose. This is the invariant
    // that makes them safe to compose: building a floor at a policy's own
    // ceiling must not then trip that ceiling.
    for (const amountOut of [999n, 1_000n, 123_457n, 7n, 10n ** 18n + 1n]) {
      for (const bps of [0n, 1n, 7n, 50n, 100n, 999n, 5_000n]) {
        const floor = minimumAmountOut(amountOut, bps);
        const reported = slippageBpsOf(amountOut, floor);
        assert.ok(
          reported <= bps,
          `floor of ${amountOut} at ${bps} bps reported ${reported} bps`,
        );
        assert.ok(floor <= amountOut, `floor ${floor} exceeded the quote ${amountOut}`);
      }
    }
  });
});

describe("swap policy", () => {
  it("allows a swap inside every bound and reports its slippage", () => {
    const quote = sepoliaQuote();
    const slippage = assertSwapAllowed(
      requestFor(quote),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assert.equal(slippage, 100n);
  });

  it("refuses a quote from another venue", () => {
    const quote = sepoliaQuote({ venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("refuses a quote from another chain", () => {
    const quote = sepoliaQuote({ chainId: 1n });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("refuses a router the policy does not authorize", () => {
    const quote = sepoliaQuote({ router: UNISWAP_SEPOLIA.quoterV2 });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("refuses an input token outside the allowlist", () => {
    const quote = sepoliaQuote({ tokenIn: UNISWAP_SEPOLIA.quoterV2 });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("refuses an output token outside the allowlist", () => {
    const quote = sepoliaQuote({ tokenOut: UNISWAP_SEPOLIA.quoterV2 });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("matches an allowlisted token regardless of address casing", () => {
    const upper = TOKEN_A_SEPOLIA.toUpperCase().replace("0X", "0x") as Address;
    const quote = sepoliaQuote({ tokenIn: upper });
    const slippage = assertSwapAllowed(
      requestFor(quote),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assert.equal(slippage, 100n);
  });

  it("refuses a swap whose input and output are the same token", () => {
    const quote = sepoliaQuote({ tokenOut: TOKEN_A_SEPOLIA });
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote),
          sepoliaPolicy({ allowedTokensOut: [TOKEN_A_SEPOLIA] }),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "INVALID_POLICY",
    );
  });

  it("refuses a recipient other than the authorized account", () => {
    const quote = sepoliaQuote();
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote, { recipient: UNISWAP_SEPOLIA.quoterV2 }),
          sepoliaPolicy(),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "INVALID_POLICY",
    );
  });

  it("refuses an input above the single-swap ceiling", () => {
    const quote = sepoliaQuote({ amountIn: 10_000_001n });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "BUDGET_EXCEEDED",
    );
  });

  it("refuses an input that would cross the daily ceiling", () => {
    const quote = sepoliaQuote({ amountIn: 1_000_000n });
    // 49_000_001 already spent plus 1_000_000 is above the 50_000_000 cap.
    assertProtocolCode(
      () =>
        assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 49_000_001n, NOW_MS, NOW_SECONDS),
      "BUDGET_EXCEEDED",
    );
  });

  it("allows an input that exactly reaches the daily ceiling", () => {
    const quote = sepoliaQuote({ amountIn: 1_000_000n });
    const slippage = assertSwapAllowed(
      requestFor(quote),
      sepoliaPolicy(),
      49_000_000n,
      NOW_MS,
      NOW_SECONDS,
    );
    assert.equal(slippage, 100n);
  });

  it("refuses a zero input", () => {
    const quote = sepoliaQuote({ amountIn: 0n });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "BUDGET_EXCEEDED",
    );
  });

  it("refuses a floor of zero, which would authorize losing the input", () => {
    const quote = sepoliaQuote();
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote, { amountOutMin: 0n }),
          sepoliaPolicy(),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "BELOW_MINIMUM",
    );
  });

  it("refuses a floor above the quoted output", () => {
    const quote = sepoliaQuote();
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote, { amountOutMin: quote.amountOut + 1n }),
          sepoliaPolicy(),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "BELOW_MINIMUM",
    );
  });

  it("refuses a floor that allows more slippage than the policy permits", () => {
    const quote = sepoliaQuote();
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote, { amountOutMin: minimumAmountOut(quote.amountOut, 101n) }),
          sepoliaPolicy({ maxSlippageBps: 100n }),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "FEE_EXCEEDED",
    );
  });

  it("refuses a quote older than the policy allows", () => {
    const quote = sepoliaQuote({ quotedAtMs: NOW_MS - 30_001 });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("accepts a quote at exactly the age limit", () => {
    const quote = sepoliaQuote({ quotedAtMs: NOW_MS - 30_000 });
    assert.equal(
      assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      100n,
    );
  });

  it("refuses a quote dated in the future", () => {
    const quote = sepoliaQuote({ quotedAtMs: NOW_MS + 1 });
    assertProtocolCode(
      () => assertSwapAllowed(requestFor(quote), sepoliaPolicy(), 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("refuses a deadline that is not in the future", () => {
    const quote = sepoliaQuote();
    assertProtocolCode(
      () =>
        assertSwapAllowed(
          requestFor(quote, { deadlineSeconds: NOW_SECONDS }),
          sepoliaPolicy(),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "QUOTE_EXPIRED",
    );
  });
});

describe("allowance and receipt checks", () => {
  it("accepts an allowance that exactly covers the input", () => {
    assert.equal(assertAllowanceCovers(1_000n, 1_000n), undefined);
  });

  it("refuses an allowance below the input", () => {
    assertProtocolCode(() => assertAllowanceCovers(999n, 1_000n), "INSUFFICIENT_FUNDS");
  });

  it("accepts a receipt that matches the plan", () => {
    const plan = prepareSepoliaSwap(
      requestFor(sepoliaQuote()),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assert.equal(
      assertReceiptMatchesPlan(plan, {
        to: plan.to,
        amountIn: plan.amountIn,
        amountOut: plan.amountOutMin,
      }),
      undefined,
    );
  });

  it("refuses a receipt from another address", () => {
    const plan = prepareSepoliaSwap(
      requestFor(sepoliaQuote()),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assertProtocolCode(
      () =>
        assertReceiptMatchesPlan(plan, {
          to: UNISWAP_SEPOLIA.quoterV2,
          amountIn: plan.amountIn,
          amountOut: plan.amountOutMin,
        }),
      "INVALID_POLICY",
    );
  });

  it("refuses a receipt that spent more input than planned", () => {
    const plan = prepareSepoliaSwap(
      requestFor(sepoliaQuote()),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assertProtocolCode(
      () =>
        assertReceiptMatchesPlan(plan, {
          to: plan.to,
          amountIn: plan.amountIn + 1n,
          amountOut: plan.amountOutMin,
        }),
      "BUDGET_EXCEEDED",
    );
  });

  it("refuses a receipt that received less than the floor", () => {
    const plan = prepareSepoliaSwap(
      requestFor(sepoliaQuote()),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assertProtocolCode(
      () =>
        assertReceiptMatchesPlan(plan, {
          to: plan.to,
          amountIn: plan.amountIn,
          amountOut: plan.amountOutMin - 1n,
        }),
      "BELOW_MINIMUM",
    );
  });
});

describe("uniswap sepolia encoding", () => {
  const plan = prepareSepoliaSwap(
    requestFor(sepoliaQuote()),
    sepoliaPolicy(),
    0n,
    NOW_MS,
    NOW_SECONDS,
  );

  it("sends the call to the authorized router and attaches no native value", () => {
    assert.equal(plan.to, UNISWAP_SEPOLIA.swapRouter02);
    assert.equal(plan.value, 0n);
    assert.equal(plan.chainId, SEPOLIA_CHAIN_ID);
  });

  it("wraps the swap in multicall(uint256,bytes[]) so the deadline is on chain", () => {
    // SwapRouter02's exactInputSingle params carry no deadline field, so expiry
    // can only be enforced through the deadline-taking multicall. Selector
    // 0x5ae401dc is multicall(uint256,bytes[]).
    assert.ok(plan.data.startsWith("0x5ae401dc"), `calldata was ${plan.data.slice(0, 10)}`);
  });

  it("carries the request's deadline into the multicall argument", () => {
    const decoded = decodeFunctionData({
      abi: [
        {
          type: "function",
          name: "multicall",
          stateMutability: "payable",
          inputs: [
            { name: "deadline", type: "uint256" },
            { name: "data", type: "bytes[]" },
          ],
          outputs: [{ name: "", type: "bytes[]" }],
        },
      ] as const,
      data: plan.data,
    });
    const [deadline, calls] = decoded.args;
    assert.equal(deadline, NOW_SECONDS + 600n);
    assert.equal(calls.length, 1);
    // 0x04e45aaf is SwapRouter02.exactInputSingle, the 7-field params shape.
    assert.ok(calls[0]?.startsWith("0x04e45aaf"), `inner call was ${calls[0]?.slice(0, 10)}`);
  });

  it("records the floor, slippage and fee tier it encoded", () => {
    assert.equal(plan.amountOutMin, 1_980_000n);
    assert.equal(plan.quotedAmountOut, 2_000_000n);
    assert.equal(plan.slippageBps, 100n);
    assert.ok(UNISWAP_FEE_TIERS.includes(plan.feeTier as 3000));
  });

  it("refuses to encode a swap the policy rejects", () => {
    assertProtocolCode(
      () =>
        prepareSepoliaSwap(
          requestFor(sepoliaQuote(), { amountOutMin: 0n }),
          sepoliaPolicy(),
          0n,
          NOW_MS,
          NOW_SECONDS,
        ),
      "BELOW_MINIMUM",
    );
  });
});

describe("saucerswap hedera encoding", () => {
  const quote: SwapQuote = {
    venue: SwapVenue.SAUCERSWAP_V2_HEDERA_TESTNET,
    chainId: HEDERA_TESTNET_CHAIN_ID,
    tokenIn: SAUCERSWAP_TESTNET.whbarToken,
    tokenOut: SAUCERSWAP_TESTNET.quoterV2,
    amountIn: 100_000_000n,
    amountOut: 2_000_000n,
    feeTier: 3000,
    quoter: SAUCERSWAP_TESTNET.quoterV2,
    router: SAUCERSWAP_TESTNET.swapRouter,
    quotedAtMs: NOW_MS,
    gasEstimate: null,
  };
  const policy = hederaSwapPolicy({
    allowedTokensIn: [SAUCERSWAP_TESTNET.whbarToken],
    allowedTokensOut: [SAUCERSWAP_TESTNET.quoterV2],
    maxAmountIn: 1_000_000_000n,
    maxDailyAmountIn: 5_000_000_000n,
    maxSlippageBps: 100n,
    recipient: SAUCERSWAP_TESTNET.whbarToken,
    quoteMaxAgeMs: 30_000,
  });
  const request: SwapRequest = {
    quote,
    amountOutMin: minimumAmountOut(quote.amountOut, 100n),
    recipient: SAUCERSWAP_TESTNET.whbarToken,
    deadlineSeconds: NOW_SECONDS + 600n,
  };
  const plan = prepareHederaSwap(request, policy, 0n, NOW_MS, NOW_SECONDS);

  it("sends the call to the authorized router on chain 296", () => {
    assert.equal(plan.to, SAUCERSWAP_TESTNET.swapRouter);
    assert.equal(plan.value, 0n);
    assert.equal(plan.chainId, 296n);
  });

  it("uses the v1 SwapRouter selector that the deployed bytecode exposes", () => {
    // The deployed router contains 0x414bf389, the original Uniswap v3
    // SwapRouter.exactInputSingle, and not SwapRouter02's 0x04e45aaf. Encoding
    // the Sepolia shape here would call a selector that does not exist.
    assert.ok(plan.data.startsWith("0x414bf389"), `calldata was ${plan.data.slice(0, 10)}`);
  });

  it("encodes the deadline inside the params struct, not in a multicall", () => {
    const decoded = decodeFunctionData({
      abi: [
        {
          type: "function",
          name: "exactInputSingle",
          stateMutability: "payable",
          inputs: [
            {
              name: "params",
              type: "tuple",
              components: [
                { name: "tokenIn", type: "address" },
                { name: "tokenOut", type: "address" },
                { name: "fee", type: "uint24" },
                { name: "recipient", type: "address" },
                { name: "deadline", type: "uint256" },
                { name: "amountIn", type: "uint256" },
                { name: "amountOutMinimum", type: "uint256" },
                { name: "sqrtPriceLimitX96", type: "uint160" },
              ],
            },
          ],
          outputs: [{ name: "", type: "uint256" }],
        },
      ] as const,
      data: plan.data,
    });
    const params = decoded.args[0];
    assert.equal(params.deadline, NOW_SECONDS + 600n);
    assert.equal(params.amountIn, 100_000_000n);
    assert.equal(params.amountOutMinimum, 1_980_000n);
    assert.equal(params.fee, 3000);
    assert.equal(params.sqrtPriceLimitX96, 0n);
    assert.equal(params.tokenIn.toLowerCase(), SAUCERSWAP_TESTNET.whbarToken);
    assert.equal(params.recipient.toLowerCase(), SAUCERSWAP_TESTNET.whbarToken);
  });

  it("produces different calldata from the Sepolia adapter for the same intent", () => {
    // Regression guard: the two venues run different router versions, so one
    // encoding must never be reused for the other.
    const sepolia = prepareSepoliaSwap(
      requestFor(sepoliaQuote()),
      sepoliaPolicy(),
      0n,
      NOW_MS,
      NOW_SECONDS,
    );
    assert.notEqual(plan.data.slice(0, 10), sepolia.data.slice(0, 10));
  });

  it("refuses a Sepolia quote offered to the Hedera adapter", () => {
    assertProtocolCode(
      () => prepareHederaSwap(requestFor(sepoliaQuote()), policy, 0n, NOW_MS, NOW_SECONDS),
      "INVALID_POLICY",
    );
  });

  it("encodes WHBAR amounts at 8 decimals, not 18", () => {
    // One WHBAR is 100_000_000 units. Treating it as 18 decimals would encode
    // 10^18 and overspend by a factor of 10^10.
    assert.equal(plan.amountIn, 100_000_000n);
  });
});

/**
 * Live reads against Sepolia. Skipped unless SEPOLIA_RPC_URL is set, because a
 * test that silently passes without touching the chain is not evidence.
 */
const sepoliaRpcUrl = process.env.SEPOLIA_RPC_URL ?? "";
describe(
  "uniswap sepolia live reads",
  { skip: sepoliaRpcUrl === "" ? "SEPOLIA_RPC_URL is not set" : false },
  () => {
    it("serves chain 11155111 and refuses a mismatched expectation", async () => {
      const client = await createVerifiedClient(sepoliaRpcUrl, SEPOLIA_CHAIN_ID);
      assert.equal(BigInt(await client.getChainId()), SEPOLIA_CHAIN_ID);
      await assert.rejects(
        () => createVerifiedClient(sepoliaRpcUrl, 1n),
        (error: unknown) => error instanceof ProtocolError && error.code === "INVALID_POLICY",
      );
    });

    it("reads WETH9's real symbol and decimals rather than assuming them", async () => {
      const client = await createVerifiedClient(sepoliaRpcUrl, SEPOLIA_CHAIN_ID);
      const facts = await readTokenFacts(client, UNISWAP_SEPOLIA.weth9);
      assert.equal(facts.symbol, "WETH");
      assert.equal(facts.decimals, 18);
    });
  },
);

/**
 * Live reads against Hedera testnet. Skipped unless HEDERA_TESTNET_RPC_URL is
 * set. No swap quote is asserted here: SaucerSwap's testnet deployment list
 * names no stablecoin, so there is no documented pair with liquidity to quote.
 */
const hederaRpcUrl = process.env.HEDERA_TESTNET_RPC_URL ?? "";
describe(
  "saucerswap hedera live reads",
  { skip: hederaRpcUrl === "" ? "HEDERA_TESTNET_RPC_URL is not set" : false },
  () => {
    let client: Awaited<ReturnType<typeof createVerifiedClient>>;

    before(async () => {
      client = await createVerifiedClient(hederaRpcUrl, HEDERA_TESTNET_CHAIN_ID);
    });

    it("serves chain 296", async () => {
      assert.equal(BigInt(await client.getChainId()), HEDERA_TESTNET_CHAIN_ID);
    });

    it("finds deployed bytecode at the router and quoter addresses", async () => {
      for (const address of [SAUCERSWAP_TESTNET.swapRouter, SAUCERSWAP_TESTNET.quoterV2]) {
        const code = await client.getCode({ address });
        assert.ok(code !== undefined && code.length > 2, `No bytecode at ${address}`);
      }
    });

    it("confirms the router exposes the v1 selector and not SwapRouter02's", async () => {
      const code = await client.getCode({ address: SAUCERSWAP_TESTNET.swapRouter });
      assert.ok(code !== undefined);
      assert.ok(code.includes("414bf389"), "v1 exactInputSingle selector is absent");
      assert.ok(
        !code.includes("04e45aaf"),
        "SwapRouter02 exactInputSingle selector is present after all; the adapter must be revisited",
      );
    });

    it("reports WHBAR's decimals as 8 from the token, not the wrapper", async () => {
      const facts = await readTokenFacts(client, SAUCERSWAP_TESTNET.whbarToken);
      assert.equal(facts.symbol, "WHBAR");
      assert.equal(facts.decimals, 8);
    });

    it("confirms the wrapper contract is not an ERC-20, so it is not a token", async () => {
      // 0.0.15057 reverts on decimals(). Using it where a token belongs is a
      // mistake the constant names are there to prevent.
      await assert.rejects(() =>
        readTokenFacts(client, SAUCERSWAP_TESTNET.whbarContract),
      );
    });
  },
);

/**
 * Guards the one assumption that cannot be read from a chain: that the
 * selectors the adapters rely on are what viem actually produces for the ABIs
 * written into them.
 */
describe("selector derivation", () => {
  it("derives 0x414bf389 for the v1 params shape", () => {
    const data = encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "exactInputSingle",
          stateMutability: "payable",
          inputs: [
            {
              name: "params",
              type: "tuple",
              components: [
                { name: "tokenIn", type: "address" },
                { name: "tokenOut", type: "address" },
                { name: "fee", type: "uint24" },
                { name: "recipient", type: "address" },
                { name: "deadline", type: "uint256" },
                { name: "amountIn", type: "uint256" },
                { name: "amountOutMinimum", type: "uint256" },
                { name: "sqrtPriceLimitX96", type: "uint160" },
              ],
            },
          ],
          outputs: [{ name: "", type: "uint256" }],
        },
      ] as const,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: SAUCERSWAP_TESTNET.whbarToken,
          tokenOut: SAUCERSWAP_TESTNET.quoterV2,
          fee: 3000,
          recipient: SAUCERSWAP_TESTNET.whbarToken,
          deadline: 1n,
          amountIn: 1n,
          amountOutMinimum: 1n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    assert.ok(data.startsWith("0x414bf389"));
  });

  it("derives 0x04e45aaf for the SwapRouter02 params shape", () => {
    const data = encodeFunctionData({
      abi: [
        {
          type: "function",
          name: "exactInputSingle",
          stateMutability: "payable",
          inputs: [
            {
              name: "params",
              type: "tuple",
              components: [
                { name: "tokenIn", type: "address" },
                { name: "tokenOut", type: "address" },
                { name: "fee", type: "uint24" },
                { name: "recipient", type: "address" },
                { name: "amountIn", type: "uint256" },
                { name: "amountOutMinimum", type: "uint256" },
                { name: "sqrtPriceLimitX96", type: "uint160" },
              ],
            },
          ],
          outputs: [{ name: "", type: "uint256" }],
        },
      ] as const,
      functionName: "exactInputSingle",
      args: [
        {
          tokenIn: UNISWAP_SEPOLIA.weth9,
          tokenOut: UNISWAP_SEPOLIA.factory,
          fee: 3000,
          recipient: UNISWAP_SEPOLIA.weth9,
          amountIn: 1n,
          amountOutMinimum: 1n,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    assert.ok(data.startsWith("0x04e45aaf"));
  });
});
