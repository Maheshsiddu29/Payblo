import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { type Address, ProtocolCode, ProtocolError, parseAddress } from "@payblo/shared";
import { ERC20_ABI, readAllowance } from "./client.ts";
import {
  type SwapPlan,
  type SwapPolicy,
  type SwapRequest,
  assertAllowanceCovers,
  assertReceiptMatchesPlan,
} from "./policy.ts";

/** Encodes a request into a plan for one venue. prepareSepoliaSwap and prepareHederaSwap fit. */
export type PrepareSwap = (
  request: SwapRequest,
  policy: SwapPolicy,
  spentTodayIn: bigint,
  nowMs: number,
  nowSeconds: bigint,
) => SwapPlan;

/** Balances that bracket one swap, in each token's native units. */
export type SwapBalances = {
  /** Payer's tokenIn balance. */
  payerTokenIn: bigint;
  /** Recipient's tokenOut balance. */
  recipientTokenOut: bigint;
};

/**
 * What one confirmed swap actually did, for EVIDENCE.md.
 *
 * Observed amounts come from balance deltas, not from the quote or the
 * router's return value. They assume nothing else moved these balances
 * between the two reads, which holds for a dedicated demo account.
 */
export type SwapEvidence = {
  venue: SwapPlan["venue"];
  chainId: bigint;
  txHash: `0x${string}`;
  blockNumber: bigint;
  gasUsed: bigint;
  payer: Address;
  plan: SwapPlan;
  before: SwapBalances;
  after: SwapBalances;
  /** tokenIn actually spent, in tokenIn native units. */
  observedAmountIn: bigint;
  /** tokenOut actually received, in tokenOut native units. */
  observedAmountOut: bigint;
};

/**
 * A swap that was mined but does not match the approved plan.
 *
 * The transaction happened, so its hash and evidence are kept on the error
 * for the record. It is never retried.
 */
export class SwapNotVerifiedError extends Error {
  readonly evidence: SwapEvidence;

  constructor(message: string, evidence: SwapEvidence) {
    super(message);
    this.name = "SwapNotVerifiedError";
    this.evidence = evidence;
  }
}

/**
 * Reads the two balances a swap moves.
 *
 * Inputs:
 *   client - Public client on the swap's chain.
 *   plan - The swap plan.
 *   payer - Account spending tokenIn.
 *
 * Returns:
 *   The payer's tokenIn and the recipient's tokenOut balance.
 *
 * Errors:
 *   Error - If the endpoint cannot be reached or a token read reverts.
 */
async function readSwapBalances(
  client: PublicClient,
  plan: SwapPlan,
  payer: Address,
): Promise<SwapBalances> {
  const [payerTokenIn, recipientTokenOut] = await Promise.all([
    client.readContract({ address: plan.tokenIn, abi: ERC20_ABI, functionName: "balanceOf", args: [payer] }),
    client.readContract({
      address: plan.tokenOut,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [plan.recipient],
    }),
  ]);
  return { payerTokenIn, recipientTokenOut };
}

/**
 * Checks, signs and sends one bounded swap, then proves what it did.
 *
 * The policy is checked again here, at send time, because a quote that was
 * fresh when a human approved it may be stale now. The endpoint's chain id,
 * the router allowance and the payer's balance are checked before signing.
 * After the receipt, the balance deltas are compared with the plan. A
 * reverted transaction or a mismatch is reported with its hash and never
 * retried: a second send could spend twice.
 *
 * Inputs:
 *   input.publicClient - Client on the swap's chain.
 *   input.walletClient - Signer for the payer. Its key never leaves it.
 *   input.request - The swap, bound to a quote.
 *   input.policy - Bounds the operator authorized.
 *   input.spentTodayIn - Input already spent at this venue today, in tokenIn
 *   native units.
 *   input.prepare - The venue's plan builder.
 *   input.nowMs - Clock, in unix milliseconds. Defaults to Date.now.
 *
 * Returns:
 *   Evidence for the confirmed swap.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the endpoint serves another chain, or
 *   any policy check fails at send time.
 *   ProtocolError INSUFFICIENT_FUNDS - If the allowance or the payer's
 *   balance does not cover the input.
 *   ProtocolError (other codes) - Any failure from the venue's plan builder.
 *   SwapNotVerifiedError - If the transaction reverted, or mined but its
 *   balance deltas do not match the plan. Carries the evidence.
 *   Error - If the endpoint cannot be reached. Whether a transaction was sent
 *   is then unknown: check the payer's history before trying again.
 */
export async function executeSwap(input: {
  publicClient: PublicClient;
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  request: SwapRequest;
  policy: SwapPolicy;
  spentTodayIn: bigint;
  prepare: PrepareSwap;
  nowMs?: () => number;
}): Promise<SwapEvidence> {
  const { publicClient, walletClient, request, policy } = input;
  const clock = input.nowMs ?? Date.now;

  const servedChainId = BigInt(await publicClient.getChainId());
  if (servedChainId !== policy.chainId) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `Endpoint serves chain ${servedChainId}, but the policy is for ${policy.chainId}`,
    );
  }

  const now = clock();
  const plan = input.prepare(request, policy, input.spentTodayIn, now, BigInt(Math.floor(now / 1000)));
  const payer = parseAddress(walletClient.account.address);

  assertAllowanceCovers(await readAllowance(publicClient, plan.tokenIn, payer, plan.to), plan.amountIn);
  const before = await readSwapBalances(publicClient, plan, payer);
  if (before.payerTokenIn < plan.amountIn) {
    throw new ProtocolError(
      ProtocolCode.INSUFFICIENT_FUNDS,
      "Payer's tokenIn balance does not cover the swap input",
    );
  }

  const txHash = await walletClient.sendTransaction({
    to: plan.to,
    data: plan.data,
    value: plan.value,
    chain: null,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
  const after = await readSwapBalances(publicClient, plan, payer);

  const evidence: SwapEvidence = {
    venue: plan.venue,
    chainId: plan.chainId,
    txHash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed,
    payer,
    plan,
    before,
    after,
    observedAmountIn: before.payerTokenIn - after.payerTokenIn,
    observedAmountOut: after.recipientTokenOut - before.recipientTokenOut,
  };

  if (receipt.status === "reverted") {
    throw new SwapNotVerifiedError(`Swap reverted in transaction ${txHash}`, evidence);
  }
  try {
    assertReceiptMatchesPlan(plan, {
      to: parseAddress(receipt.to ?? "0x0000000000000000000000000000000000000000"),
      amountIn: evidence.observedAmountIn,
      amountOut: evidence.observedAmountOut,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Receipt does not match the plan";
    throw new SwapNotVerifiedError(`${reason} (transaction ${txHash})`, evidence);
  }
  return evidence;
}

/**
 * Converts swap evidence to JSON-safe values, with every amount as a decimal
 * integer string in its token's native units.
 *
 * Inputs:
 *   evidence - Evidence from executeSwap.
 *
 * Returns:
 *   A plain object that JSON.stringify can write.
 *
 * Errors: None.
 */
export function swapEvidenceToJson(evidence: SwapEvidence): Record<string, unknown> {
  return JSON.parse(
    JSON.stringify(evidence, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value)),
  ) as Record<string, unknown>;
}
