import {
  BPS_DENOMINATOR,
  type Address,
  ProtocolCode,
  ProtocolError,
  assertUint256,
  parseAddress,
} from "@payblo/shared";

/**
 * Chains this adapter set covers.
 *
 * Each value names one network and one DEX. There is no generic "EVM" case,
 * because a route, a router address and a token's decimals are never shared
 * between the two.
 */
export const SwapVenue = {
  UNISWAP_V3_SEPOLIA: "UNISWAP_V3_SEPOLIA",
  SAUCERSWAP_V2_HEDERA_TESTNET: "SAUCERSWAP_V2_HEDERA_TESTNET",
} as const;

export type SwapVenue = (typeof SwapVenue)[keyof typeof SwapVenue];

/**
 * A quote read from a venue's quoter at a point in time.
 *
 * amountIn and amountOut are integers in each token's own native units. The
 * decimals differ per token and per chain, so a caller must never compare an
 * amount across venues without converting. Sepolia USDC is 6 decimals and
 * WHBAR on Hedera is 8, not 18.
 */
export type SwapQuote = {
  venue: SwapVenue;
  chainId: bigint;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  feeTier: number;
  quoter: Address;
  router: Address;
  /** Unix milliseconds the quoter answered. Freshness is checked against it. */
  quotedAtMs: number;
  /** Gas the quoter reported for the swap, or null when it did not say. */
  gasEstimate: bigint | null;
};

/**
 * The bounds a swap must satisfy before it may be prepared or sent.
 *
 * Everything here is an explicit ceiling or an exact match. Nothing is
 * inferred from the quote, because the point of the policy is to catch a
 * quote that moved, a route that was substituted, or an amount above what the
 * operator authorized.
 */
export type SwapPolicy = {
  venue: SwapVenue;
  chainId: bigint;
  /** Exact router the transaction may call. A different address is refused. */
  router: Address;
  /** Tokens that may be spent. An address outside this list is refused. */
  allowedTokensIn: readonly Address[];
  /** Tokens that may be received. */
  allowedTokensOut: readonly Address[];
  /** Ceiling on one swap, in tokenIn native units. */
  maxAmountIn: bigint;
  /** Ceiling on the UTC day's spend for this venue, in tokenIn native units. */
  maxDailyAmountIn: bigint;
  /** Largest shortfall against the quote that may be accepted, in basis points. */
  maxSlippageBps: bigint;
  /** Exact account that must receive tokenOut. */
  recipient: Address;
  /** How old a quote may be when it is used, in milliseconds. */
  quoteMaxAgeMs: number;
};

/** A swap the caller wants to make, bound to one quote. */
export type SwapRequest = {
  quote: SwapQuote;
  /** Floor on tokens received, in tokenOut native units. Never zero. */
  amountOutMin: bigint;
  recipient: Address;
  /** Unix seconds the router must not execute after. */
  deadlineSeconds: bigint;
};

/** An unsigned transaction plus the reasoning behind it, for review. */
export type SwapPlan = {
  venue: SwapVenue;
  chainId: bigint;
  /** Router the call goes to. Matches the policy, by construction. */
  to: Address;
  /** ABI-encoded call. No key is needed to produce it and none is held here. */
  data: `0x${string}`;
  /** Native value sent. Zero for an ERC-20 input. */
  value: bigint;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** What the quoter said at quote time. */
  quotedAmountOut: bigint;
  /** The floor actually encoded into the call. */
  amountOutMin: bigint;
  /** Shortfall the floor allows against the quote, in basis points. */
  slippageBps: bigint;
  feeTier: number;
  recipient: Address;
  deadlineSeconds: bigint;
  gasEstimate: bigint | null;
  quotedAtMs: number;
};

/**
 * Calculates the smallest output a quote may legitimately produce.
 *
 * Rounding is up. A lower floor tolerates a larger loss, so rounding down
 * would quietly allow slightly more slippage than the basis points state, and
 * it would also break composition: a floor built here at the policy's own
 * maxSlippageBps could then be refused by assertSwapAllowed for exceeding it,
 * because slippageBpsOf rounds the other way. Rounding up keeps
 * slippageBpsOf(amountOut, minimumAmountOut(amountOut, n)) <= n for every n.
 * A zero result is refused by the caller rather than returned as a valid
 * floor, because a floor of zero authorizes losing the whole input.
 *
 * Inputs:
 *   amountOut - Quoted output in tokenOut native units.
 *   slippageBps - Shortfall allowed, in basis points. 10000 is 100 percent.
 *
 * Returns:
 *   The floor in tokenOut native units, rounded up.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amountOut is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amountOut exceeds uint256, or
 *   slippageBps is outside 0 to 10000.
 */
export function minimumAmountOut(amountOut: bigint, slippageBps: bigint): bigint {
  assertUint256(amountOut, "amountOut");
  if (slippageBps < 0n || slippageBps > BPS_DENOMINATOR) {
    throw new ProtocolError(
      ProtocolCode.AMOUNT_OVERFLOW,
      "slippageBps must be from 0 to 10000",
    );
  }
  // Ceiling division: ceil(amountOut * (10000 - slippageBps) / 10000).
  const numerator = amountOut * (BPS_DENOMINATOR - slippageBps);
  return (numerator + BPS_DENOMINATOR - 1n) / BPS_DENOMINATOR;
}

/**
 * Reports the shortfall a floor allows against a quote, in basis points.
 *
 * Inputs:
 *   amountOut - Quoted output in tokenOut native units. Must be positive.
 *   amountOutMin - The floor being used, in the same units.
 *
 * Returns:
 *   Basis points of shortfall, rounded up so the reported slippage is never
 *   flattered. Zero when the floor equals or exceeds the quote.
 *
 * Errors:
 *   ProtocolError BUDGET_EXCEEDED - If amountOut is not positive.
 */
export function slippageBpsOf(amountOut: bigint, amountOutMin: bigint): bigint {
  if (amountOut <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Quoted output must be positive");
  }
  if (amountOutMin >= amountOut) {
    return 0n;
  }
  const shortfall = amountOut - amountOutMin;
  // Round up: ceil(shortfall * 10000 / amountOut).
  return (shortfall * BPS_DENOMINATOR + amountOut - 1n) / amountOut;
}

/**
 * Checks that an address appears in an allowlist, comparing exact bytes.
 *
 * Both sides are normalized to lowercase first, so a checksummed address and
 * its lowercase form are the same entry. Nothing is matched by prefix or by
 * symbol, because a token that merely looks right is the substitution this
 * guards against.
 *
 * Inputs:
 *   candidate - Address to check.
 *   allowed - Addresses that are permitted.
 *   label - Field name quoted in the error.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an address is not 20 bytes of hex.
 *   ProtocolError INVALID_POLICY - If the candidate is not in the list.
 */
function assertAllowed(
  candidate: Address,
  allowed: readonly Address[],
  label: string,
): void {
  const needle = parseAddress(candidate);
  const found = allowed.some((entry) => parseAddress(entry) === needle);
  if (!found) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${label} is not an allowed address for this venue`,
    );
  }
}

/**
 * Checks a swap against its policy before anything is encoded or sent.
 *
 * This is the whole guard. It refuses a swap whose venue, chain, router,
 * tokens or recipient differ by a single byte from what was authorized; whose
 * input is above the single-swap or daily ceiling; whose output floor is zero,
 * above the quote, or further below it than the allowed slippage; whose quote
 * is older than the policy permits; or whose deadline has passed. A caller
 * must run this again immediately before sending, because a quote that was
 * fresh when it was read may be stale by the time a human approves it.
 *
 * Inputs:
 *   request - The swap and the quote it is bound to.
 *   policy - The bounds the operator authorized.
 *   spentTodayIn - Already-spent input for this venue in the current UTC day,
 *   in tokenIn native units.
 *   nowMs - Current unix milliseconds, for the freshness check.
 *   nowSeconds - Current unix seconds, for the deadline check.
 *
 * Returns:
 *   The shortfall the floor allows, in basis points, for the record.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the venue, chain, router, token or
 *   recipient does not match, or the quote is stale.
 *   ProtocolError BUDGET_EXCEEDED - If the input is above the single-swap or
 *   daily ceiling, or the quote's output is not positive.
 *   ProtocolError BELOW_MINIMUM - If the output floor is zero or above the
 *   quoted output.
 *   ProtocolError FEE_EXCEEDED - If the floor is further below the quote than
 *   maxSlippageBps allows.
 *   ProtocolError QUOTE_EXPIRED - If the deadline is not in the future.
 */
export function assertSwapAllowed(
  request: SwapRequest,
  policy: SwapPolicy,
  spentTodayIn: bigint,
  nowMs: number,
  nowSeconds: bigint,
): bigint {
  const quote = request.quote;

  if (quote.venue !== policy.venue) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Quote is for a different venue");
  }
  if (quote.chainId !== policy.chainId) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Quote is for a different chain");
  }
  if (parseAddress(quote.router) !== parseAddress(policy.router)) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Quote names a router the policy does not authorize",
    );
  }

  assertAllowed(quote.tokenIn, policy.allowedTokensIn, "tokenIn");
  assertAllowed(quote.tokenOut, policy.allowedTokensOut, "tokenOut");
  if (parseAddress(quote.tokenIn) === parseAddress(quote.tokenOut)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "tokenIn and tokenOut are the same");
  }

  if (parseAddress(request.recipient) !== parseAddress(policy.recipient)) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Recipient does not match the authorized account",
    );
  }

  assertUint256(quote.amountIn, "amountIn");
  assertUint256(request.amountOutMin, "amountOutMin");
  if (quote.amountIn <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "amountIn must be positive");
  }
  if (quote.amountOut <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Quoted output must be positive");
  }
  if (quote.amountIn > policy.maxAmountIn) {
    throw new ProtocolError(
      ProtocolCode.BUDGET_EXCEEDED,
      "amountIn is above the authorized maximum for one swap",
    );
  }

  assertUint256(spentTodayIn, "spentTodayIn");
  if (spentTodayIn + quote.amountIn > policy.maxDailyAmountIn) {
    throw new ProtocolError(
      ProtocolCode.BUDGET_EXCEEDED,
      "Swap would exceed the authorized input for this UTC day",
    );
  }

  if (request.amountOutMin <= 0n) {
    throw new ProtocolError(
      ProtocolCode.BELOW_MINIMUM,
      "amountOutMin must be positive, or the swap authorizes losing the input",
    );
  }
  if (request.amountOutMin > quote.amountOut) {
    throw new ProtocolError(
      ProtocolCode.BELOW_MINIMUM,
      "amountOutMin is above the quoted output, so the swap cannot succeed",
    );
  }

  const slippage = slippageBpsOf(quote.amountOut, request.amountOutMin);
  if (slippage > policy.maxSlippageBps) {
    throw new ProtocolError(
      ProtocolCode.FEE_EXCEEDED,
      "amountOutMin allows more slippage than the policy permits",
    );
  }

  if (!Number.isFinite(nowMs) || !Number.isInteger(quote.quotedAtMs)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Quote timestamp is not a whole number");
  }
  const ageMs = nowMs - quote.quotedAtMs;
  if (ageMs < 0) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Quote is dated in the future");
  }
  if (ageMs > policy.quoteMaxAgeMs) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Quote is older than the policy allows; read a fresh one",
    );
  }

  assertUint256(request.deadlineSeconds, "deadlineSeconds");
  if (request.deadlineSeconds <= nowSeconds) {
    throw new ProtocolError(ProtocolCode.QUOTE_EXPIRED, "Swap deadline is not in the future");
  }

  return slippage;
}

/**
 * Checks that an ERC-20 allowance covers the input before a swap is sent.
 *
 * Kept separate from assertSwapAllowed because it needs a chain read, while
 * the policy check is pure. A swap sent without this fails at the router and
 * wastes gas.
 *
 * Inputs:
 *   allowance - Current allowance of the router over the payer's tokenIn.
 *   amountIn - Input the swap will spend, in tokenIn native units.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INSUFFICIENT_FUNDS - If the allowance is below the input.
 */
export function assertAllowanceCovers(allowance: bigint, amountIn: bigint): void {
  assertUint256(allowance, "allowance");
  assertUint256(amountIn, "amountIn");
  if (allowance < amountIn) {
    throw new ProtocolError(
      ProtocolCode.INSUFFICIENT_FUNDS,
      "Router allowance does not cover the swap input",
    );
  }
}

/**
 * Checks that an observed receipt matches the plan that was approved.
 *
 * A swap is only evidence if what landed is what was authorized. This
 * compares the router actually called, the input actually spent, and the
 * output actually received against the plan and its floor.
 *
 * Inputs:
 *   plan - The plan that was approved and sent.
 *   observed.to - Address the transaction called.
 *   observed.amountIn - Input actually spent, from balance deltas.
 *   observed.amountOut - Output actually received, from balance deltas.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the transaction called another address.
 *   ProtocolError BUDGET_EXCEEDED - If more input was spent than planned.
 *   ProtocolError BELOW_MINIMUM - If less output arrived than the floor.
 */
export function assertReceiptMatchesPlan(
  plan: SwapPlan,
  observed: { to: Address; amountIn: bigint; amountOut: bigint },
): void {
  if (parseAddress(observed.to) !== parseAddress(plan.to)) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Transaction called an address other than the planned router",
    );
  }
  if (observed.amountIn > plan.amountIn) {
    throw new ProtocolError(
      ProtocolCode.BUDGET_EXCEEDED,
      "Swap spent more input than the plan authorized",
    );
  }
  if (observed.amountOut < plan.amountOutMin) {
    throw new ProtocolError(
      ProtocolCode.BELOW_MINIMUM,
      "Swap received less output than the floor in the plan",
    );
  }
}
