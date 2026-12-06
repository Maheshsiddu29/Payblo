/**
 * EX05 swap command: dry-run plan by default, one bounded swap on request.
 *
 *   node src/dex/swap-cli.ts --venue uniswap-sepolia \
 *     --token-in 0x... --token-out 0x... --amount-in 1000000 \
 *     --max-amount-in 1000000 --fee-tier 3000 --max-slippage-bps 100 \
 *     --payer 0x...
 *
 * Without --broadcast it reads only: chain id, token facts, pool liquidity,
 * a live quote, balance, allowance and a gas estimate, and prints the exact
 * transaction that would be sent. Nothing is signed.
 *
 * With --broadcast it also needs --amount-out-min (the floor a human approved
 * from the dry run) and SWAP_PRIVATE_KEY in the environment, whose address
 * must equal --payer. It re-quotes, re-checks the policy, sends once, and
 * writes the evidence file. Testnets only: each venue is pinned to its chain
 * id and the endpoint is verified against it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { http, createWalletClient } from "viem";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, ProtocolError, parseAddress } from "@payblo/shared";
import { ERC20_ABI, createVerifiedClient, readAllowance, readTokenFacts } from "./client.ts";
import { type PrepareSwap, SwapNotVerifiedError, executeSwap, swapEvidenceToJson } from "./execute.ts";
import { type SwapPolicy, type SwapQuote, minimumAmountOut } from "./policy.ts";
import * as saucerswap from "./saucerswap.ts";
import * as uniswap from "./uniswap.ts";

/** How old a quote may be when the swap is sent. */
const QUOTE_MAX_AGE_MS = 60_000;

/** Everything that differs between the two venues. */
type Venue = {
  chainId: bigint;
  rpcEnv: string;
  quote: (client: PublicClient, tokenIn: Address, tokenOut: Address, amountIn: bigint, fee: number) => Promise<SwapQuote>;
  policy: (bounds: Parameters<typeof uniswap.sepoliaSwapPolicy>[0]) => SwapPolicy;
  prepare: PrepareSwap;
  findPool: ((client: PublicClient, a: Address, b: Address, fee: number) => Promise<{ pool: Address | null; liquidity: bigint }>) | null;
};

const VENUES: Record<string, Venue> = {
  "uniswap-sepolia": {
    chainId: uniswap.SEPOLIA_CHAIN_ID,
    rpcEnv: "SEPOLIA_RPC_URL",
    quote: uniswap.quoteExactInputSingle,
    policy: uniswap.sepoliaSwapPolicy,
    prepare: uniswap.prepareSepoliaSwap,
    findPool: uniswap.findPool,
  },
  "saucerswap-hedera": {
    chainId: saucerswap.HEDERA_TESTNET_CHAIN_ID,
    rpcEnv: "HEDERA_TESTNET_RPC_URL",
    quote: saucerswap.quoteExactInputSingle,
    policy: saucerswap.hederaSwapPolicy,
    prepare: saucerswap.prepareHederaSwap,
    findPool: null,
  },
};

/**
 * Reads a required string flag.
 *
 * Inputs:
 *   values - Parsed flags.
 *   name - Flag name without dashes.
 *
 * Returns:
 *   The trimmed value.
 *
 * Errors:
 *   Error - If the flag is missing or empty.
 */
function required(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`--${name} is required`);
  }
  return value.trim();
}

/**
 * Parses a non-negative integer flag in base units.
 *
 * Inputs:
 *   text - Flag value.
 *   name - Flag name, for the error.
 *
 * Returns:
 *   The integer.
 *
 * Errors:
 *   Error - If the text is not a plain decimal integer.
 */
function integer(text: string, name: string): bigint {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a whole number in base units`);
  return BigInt(text);
}

/**
 * Converts bigints to strings for printing.
 *
 * Inputs:
 *   value - Anything JSON can hold, plus bigints.
 *
 * Returns:
 *   Pretty JSON text.
 *
 * Errors: None.
 */
function show(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => (typeof item === "bigint" ? item.toString() : item), 2);
}

/**
 * Runs the command.
 *
 * Inputs: none. Reads flags from argv and the RPC URL and, with
 * --broadcast, SWAP_PRIVATE_KEY from the environment.
 *
 * Returns: nothing. Prints the plan or the evidence as JSON.
 *
 * Errors:
 *   Error - If a flag or setting is missing or invalid. ProtocolError - If a
 *   policy check fails. SwapNotVerifiedError - If a sent swap reverted or did
 *   not match the plan; its evidence is still written. The process exits 1.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      venue: { type: "string" },
      "token-in": { type: "string" },
      "token-out": { type: "string" },
      "amount-in": { type: "string" },
      "max-amount-in": { type: "string" },
      "fee-tier": { type: "string" },
      "max-slippage-bps": { type: "string" },
      payer: { type: "string" },
      recipient: { type: "string" },
      "amount-out-min": { type: "string" },
      "deadline-minutes": { type: "string", default: "10" },
      "decision-ref": { type: "string" },
      "evidence-dir": { type: "string" },
      broadcast: { type: "boolean", default: false },
    },
  });

  const venueName = required(values, "venue");
  const venue = VENUES[venueName];
  if (venue === undefined) throw new Error(`--venue must be one of ${Object.keys(VENUES).join(", ")}`);
  const rpcUrl = (process.env[venue.rpcEnv] ?? "").trim();
  if (rpcUrl.length === 0) throw new Error(`${venue.rpcEnv} is not set`);

  const tokenIn = parseAddress(required(values, "token-in"));
  const tokenOut = parseAddress(required(values, "token-out"));
  const amountIn = integer(required(values, "amount-in"), "amount-in");
  const maxAmountIn = integer(required(values, "max-amount-in"), "max-amount-in");
  const feeTier = Number(integer(required(values, "fee-tier"), "fee-tier"));
  const maxSlippageBps = integer(required(values, "max-slippage-bps"), "max-slippage-bps");
  const payer = parseAddress(required(values, "payer"));
  const recipient = parseAddress(values.recipient ?? payer);
  const deadlineMinutes = Number(integer(values["deadline-minutes"] ?? "10", "deadline-minutes"));
  if (deadlineMinutes < 1 || deadlineMinutes > 30) throw new Error("--deadline-minutes must be 1 to 30");
  const decisionRef = values["decision-ref"] ?? null;

  const client = await createVerifiedClient(rpcUrl, venue.chainId);
  const policy = venue.policy({
    allowedTokensIn: [tokenIn],
    allowedTokensOut: [tokenOut],
    maxAmountIn,
    // One swap per run: the daily ceiling is the single-swap ceiling.
    maxDailyAmountIn: maxAmountIn,
    maxSlippageBps,
    recipient,
    quoteMaxAgeMs: QUOTE_MAX_AGE_MS,
  });
  const deadlineFor = (): bigint => BigInt(Math.floor(Date.now() / 1000) + deadlineMinutes * 60);

  const [factsIn, factsOut] = await Promise.all([
    readTokenFacts(client, tokenIn),
    readTokenFacts(client, tokenOut),
  ]);
  const pool = venue.findPool === null ? null : await venue.findPool(client, tokenIn, tokenOut, feeTier);
  if (pool !== null && (pool.pool === null || pool.liquidity === 0n)) {
    throw new Error(`No pool with liquidity for this pair at fee tier ${feeTier}; no other tier is tried`);
  }
  const quote = await venue.quote(client, tokenIn, tokenOut, amountIn, feeTier);
  const suggestedFloor = minimumAmountOut(quote.amountOut, maxSlippageBps);

  if (!values.broadcast) {
    const amountOutMin =
      values["amount-out-min"] === undefined ? suggestedFloor : integer(values["amount-out-min"], "amount-out-min");
    const plan = venue.prepare(
      { quote, amountOutMin, recipient, deadlineSeconds: deadlineFor() },
      policy,
      0n,
      Date.now(),
      BigInt(Math.floor(Date.now() / 1000)),
    );
    const [balance, allowance, gasPrice] = await Promise.all([
      client.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: "balanceOf", args: [payer] }),
      readAllowance(client, tokenIn, payer, plan.to),
      client.getGasPrice(),
    ]);
    let gas: { estimate: bigint | null; maxFeeNative: bigint | null; note: string } = {
      estimate: null,
      maxFeeNative: null,
      note: "",
    };
    try {
      const estimate = await client.estimateGas({ account: payer, to: plan.to, data: plan.data, value: plan.value });
      gas = { estimate, maxFeeNative: estimate * gasPrice, note: "estimated against current state" };
    } catch (error) {
      gas.note = `not estimable now (${error instanceof Error ? error.message.split("\n")[0] : "unknown"}); usually the allowance or balance below`;
    }
    console.log(
      show({
        mode: "DRY RUN: nothing signed or sent",
        venue: venueName,
        chainId: venue.chainId,
        router: plan.to,
        tokenIn: { address: tokenIn, ...factsIn },
        tokenOut: { address: tokenOut, ...factsOut },
        pool,
        amountIn: plan.amountIn,
        quotedAmountOut: plan.quotedAmountOut,
        amountOutMin: plan.amountOutMin,
        slippageBps: plan.slippageBps,
        feeTier,
        payer,
        recipient,
        deadlineSeconds: plan.deadlineSeconds,
        payerBalanceIn: balance,
        routerAllowance: allowance,
        readyToSend: balance >= plan.amountIn && allowance >= plan.amountIn,
        gas,
        gasPriceWei: gasPrice,
        calldata: plan.data,
        decisionRef,
        toBroadcast: `rerun with --broadcast --amount-out-min ${plan.amountOutMin} and SWAP_PRIVATE_KEY set for ${payer}`,
      }),
    );
    return;
  }

  const approvedFloor = values["amount-out-min"];
  if (approvedFloor === undefined) {
    throw new Error("--broadcast needs --amount-out-min: the floor approved from the dry run");
  }
  const privateKey = (process.env.SWAP_PRIVATE_KEY ?? "").trim();
  if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("--broadcast needs SWAP_PRIVATE_KEY: 0x followed by 64 hex characters");
  }
  const account = privateKeyToAccount(privateKey as `0x${string}`);
  if (parseAddress(account.address) !== payer) {
    throw new Error("SWAP_PRIVATE_KEY does not belong to --payer; nothing was sent");
  }
  const walletClient = createWalletClient({ account, transport: http(rpcUrl) });

  const evidenceDir =
    values["evidence-dir"] ?? join(import.meta.dirname, "..", "..", "..", "..", "deployments", "evidence");
  const writeEvidence = (record: Record<string, unknown>, txHash: string): string => {
    mkdirSync(evidenceDir, { recursive: true });
    const file = join(evidenceDir, `swap-${venueName}-${txHash}.json`);
    writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`);
    return file;
  };
  const context = {
    rpcHost: new URL(rpcUrl).host,
    tokenIn: { address: tokenIn, ...factsIn },
    tokenOut: { address: tokenOut, ...factsOut },
    decisionRef,
    recordedAt: new Date().toISOString(),
  };

  try {
    const evidence = await executeSwap({
      publicClient: client,
      walletClient,
      request: { quote, amountOutMin: integer(approvedFloor, "amount-out-min"), recipient, deadlineSeconds: deadlineFor() },
      policy,
      spentTodayIn: 0n,
      prepare: venue.prepare,
    });
    const file = writeEvidence({ verified: true, ...context, ...swapEvidenceToJson(evidence) }, evidence.txHash);
    console.log(show({ mode: "SENT", verified: true, txHash: evidence.txHash, evidenceFile: file, evidence }));
  } catch (error) {
    if (error instanceof SwapNotVerifiedError) {
      const file = writeEvidence(
        { verified: false, problem: error.message, ...context, ...swapEvidenceToJson(error.evidence) },
        error.evidence.txHash,
      );
      console.error(`Swap NOT verified: ${error.message}. Evidence: ${file}. Do not retry before reconciling.`);
    }
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof ProtocolError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exit(1);
});
