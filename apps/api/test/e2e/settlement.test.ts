/**
 * INT01 end-to-end suite on a local chain.
 *
 * Starts its own Anvil, deploys the real SettlerRegistry and SettlementVault
 * from the Foundry artifacts, and drives the real API routes, job handlers
 * and worker against a real PostgreSQL. Only the payout provider is the
 * labeled simulator, wrapped so a test can force an unknown status or a
 * process crash. Nothing here touches a public network, and nothing it
 * produces is evidence of a testnet run: chain id 31337 is a local chain.
 *
 * Keys are Anvil's published development keys. They hold value only on a
 * local Anvil chain.
 *
 * Run: pnpm --filter @payblo/api test:e2e (needs TEST_DATABASE_URL, anvil,
 * and contracts built with forge).
 */
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import {
  type Abi,
  type Account,
  type Chain,
  type Hex,
  type PublicClient,
  type Transport,
  type WalletClient,
  createPublicClient,
  createWalletClient,
  http,
  keccak256,
  parseEventLogs,
  toHex,
} from "viem";
import { privateKeyToAccount, sign } from "viem/accounts";
import { type Address, type Bytes32, OrderState, ProviderStatus, type Quote, hashQuote, quoteToJson } from "@payblo/shared";
import { buildApp } from "../../src/app.ts";
import type { ChainConfig, PersistenceConfig } from "../../src/config.ts";
import { loadPersistenceConfig } from "../../src/config.ts";
import { readOrder } from "../../src/chain/vault.ts";
import { createPool, runMigrations } from "../../src/db.ts";
import {
  type ChainDeps,
  type PayoutDeps,
  RECONCILE_INTERVAL_MS,
  buildHandlers,
  enqueueObservation,
  enqueueReconciliationTick,
} from "../../src/handlers.ts";
import { type CashfreeClient, createCashfreeSimulator, transferIdFor } from "../../src/providers/cashfree.ts";
import { type WorkerTick, runOnce } from "../../src/worker.ts";

const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const CONTRACTS = join(import.meta.dirname, "..", "..", "..", "..", "contracts");

/**
 * Finds anvil on PATH or in Foundry's default install directory.
 *
 * Inputs: none.
 *
 * Returns:
 *   The anvil path, or null when it is not installed.
 *
 * Errors: None.
 */
function findAnvil(): string | null {
  const home = join(process.env.HOME ?? "", ".foundry", "bin", "anvil");
  for (const candidate of ["anvil", home]) {
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {
      // Not here; try the next location.
    }
  }
  return null;
}

const ANVIL = findAnvil();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set"
    : ANVIL === null
      ? "anvil is not installed"
      : false;

const PORT = 8548;
const RPC = `http://127.0.0.1:${PORT}`;
const CHAIN_ID = 31337n;

// Anvil's published development keys, indexes 0 to 4.
const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  coordinator: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  attestor: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  settler: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
  customer: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a",
} as const satisfies Record<string, Hex>;

const TOKEN = "e2e-".padEnd(32, "x");
const DEPOSIT_USDC = 100_000_000n;
const MAX_DEBIT_USDC = 10_000_000n;
const MAX_FEE_USDC = 500_000n;
const MIN_INR_PAISE = 80_000n;
const PRINCIPAL_USDC = 9_000_000n;
const FEE_USDC = 200_000n;

/** Behavior forced on one transfer by a test. */
type Forced = "fail" | "unknown" | "crash-after-submit";

let anvil: ChildProcess;
let pool: Pool;
let schema: string;
let config: PersistenceConfig;
let app: ReturnType<typeof buildApp>;
let publicClient: PublicClient;
let chainConfig: ChainConfig;
let handlers: ReturnType<typeof buildHandlers>;
let tokenAbi: Abi;
let vaultAbi: Abi;
let registryAbi: Abi;
let tokenAddress: Address;
let vaultAddress: Address;
let registryAddress: Address;
let clock = Date.now();
let nonce = 1n;
const forced = new Map<string, Forced>();
const initiated = new Map<string, number>();
const failures: WorkerTick[] = [];

/**
 * Reads a Foundry artifact's ABI and creation bytecode.
 *
 * Inputs:
 *   file - Source file name, e.g. "SettlementVault.sol".
 *   name - Contract name.
 *
 * Returns:
 *   The ABI and bytecode.
 *
 * Errors:
 *   Error - If the artifact is missing; run forge build first.
 */
function artifact(file: string, name: string): { abi: Abi; bytecode: Hex } {
  const path = join(CONTRACTS, "out", file, `${name}.json`);
  if (!existsSync(path)) throw new Error(`Missing ${path}; run forge build --root contracts`);
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: parsed.abi, bytecode: parsed.bytecode.object };
}

/**
 * A wallet for one Anvil key.
 *
 * Inputs:
 *   key - Private key.
 *
 * Returns:
 *   A wallet client on the local chain.
 *
 * Errors: None.
 */
function wallet(key: Hex): WalletClient<Transport, Chain | undefined, Account> {
  return createWalletClient({ account: privateKeyToAccount(key), transport: http(RPC) });
}

/**
 * Sends one contract call from a key and waits for it to succeed.
 *
 * Inputs:
 *   key - Sender's private key.
 *   address - Contract.
 *   abi - Contract ABI.
 *   functionName - Function to call.
 *   args - Arguments.
 *
 * Returns:
 *   The receipt.
 *
 * Errors:
 *   AssertionError - If the transaction reverted.
 */
async function send(key: Hex, address: Address, abi: Abi, functionName: string, args: unknown[]) {
  const hash = await wallet(key).writeContract({ address, abi, functionName, args, chain: null });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  assert.equal(receipt.status, "success", `${functionName} reverted`);
  return receipt;
}

/**
 * Reads a token balance.
 *
 * Inputs:
 *   account - Holder.
 *
 * Returns:
 *   Balance in base units.
 *
 * Errors: None expected on a local chain.
 */
async function tokenBalance(account: Address): Promise<bigint> {
  return (await publicClient.readContract({
    address: tokenAddress,
    abi: tokenAbi,
    functionName: "balanceOf",
    args: [account],
  })) as bigint;
}

/**
 * Reads the vault's available and locked balance for a customer.
 *
 * Inputs:
 *   account - Customer.
 *
 * Returns:
 *   available and locked, in base units.
 *
 * Errors: None expected on a local chain.
 */
async function vaultBalances(account: Address): Promise<{ available: bigint; locked: bigint }> {
  const read = (functionName: string) =>
    publicClient.readContract({ address: vaultAddress, abi: vaultAbi, functionName, args: [account] }) as Promise<bigint>;
  const [available, locked] = await Promise.all([read("availableBalance"), read("lockedBalance")]);
  return { available, locked };
}

/**
 * One scheduler pass: advance the clock one interval, queue the observer and
 * reconciliation ticks exactly as server.ts does, then run the worker until
 * it is idle.
 *
 * Inputs: none.
 *
 * Returns: nothing. Failed ticks are appended to failures.
 *
 * Errors:
 *   DatabaseError - If the queue cannot be read.
 */
async function pump(): Promise<void> {
  clock += RECONCILE_INTERVAL_MS;
  await enqueueObservation(pool, chainConfig, clock);
  await enqueueReconciliationTick(pool, clock);
  for (let pass = 0; pass < 100; pass += 1) {
    const tick = await runOnce({ pool, config, handlers });
    if (tick.outcome === "idle") return;
    if (tick.outcome === "failed") failures.push(tick);
  }
  throw new Error("Worker did not go idle in 100 passes");
}

/**
 * Pumps until the API reports an order in one state.
 *
 * Inputs:
 *   orderId - Order to watch.
 *   state - State to wait for.
 *   maxPumps - Passes to allow.
 *
 * Returns:
 *   The API's order view.
 *
 * Errors:
 *   AssertionError - If the state is not reached in time.
 */
async function pumpUntil(orderId: Bytes32, state: string, maxPumps = 12): Promise<Record<string, any>> {
  let last: Record<string, any> | null = null;
  for (let index = 0; index < maxPumps; index += 1) {
    await pump();
    last = await orderView(orderId);
    if (last?.order?.state === state) return last;
  }
  const jobs = await pool.query(
    "SELECT kind, state, attempt_number, last_error FROM jobs WHERE order_id = $1 ORDER BY job_id",
    [orderId],
  );
  const events = await pool.query(
    "SELECT provider_event_id, provider_status FROM provider_events ORDER BY received_at",
  );
  const unresolved = await pool.query("SELECT kind, order_id, reason FROM unresolved_observations");
  const cursors = await pool.query("SELECT * FROM chain_cursors");
  const head = await publicClient.getBlockNumber();
  assert.fail(
    `Order ${orderId} did not reach ${state}; last seen ${JSON.stringify(last?.order ?? null)}; ` +
      `jobs ${JSON.stringify(jobs.rows)}; provider events ${JSON.stringify(events.rows)}; ` +
      `unresolved ${JSON.stringify(unresolved.rows)}; cursors ${JSON.stringify(cursors.rows)}; head ${head}; ` +
      `worker failures ${JSON.stringify(failures)}`,
  );
}

/**
 * Reads GET /orders/:id through the real route.
 *
 * Inputs:
 *   orderId - Order id.
 *
 * Returns:
 *   The parsed body, or null on 404.
 *
 * Errors:
 *   AssertionError - On any other status.
 */
async function orderView(orderId: Bytes32): Promise<Record<string, any> | null> {
  const response = await app.inject({
    method: "GET",
    url: `/orders/${orderId}`,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
  if (response.statusCode === 404) return null;
  assert.equal(response.statusCode, 200, response.body);
  return response.json() as Record<string, any>;
}

/**
 * Creates an intent through POST /intents, then locks it from the
 * customer's wallet the way /pay does.
 *
 * Inputs:
 *   recipient - UPI identifier for the payout.
 *
 * Returns:
 *   The order id from IntentConsumed and the intent's recipient commitment.
 *
 * Errors:
 *   AssertionError - If the API or the lock fails.
 */
async function lockOrder(recipient: string): Promise<{ orderId: Bytes32; recipientCommitment: Bytes32 }> {
  const response = await app.inject({
    method: "POST",
    url: "/intents",
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: {
      idempotencyKey: `e2e-${randomBytes(6).toString("hex")}`,
      recipient,
      settlementAsset: tokenAddress,
      maxDebitUsdc: MAX_DEBIT_USDC.toString(),
      maxFeeUsdc: MAX_FEE_USDC.toString(),
      minInrPaise: MIN_INR_PAISE.toString(),
      riskPreference: "BALANCED",
      deadlineSeconds: String(Math.floor(Date.now() / 1000) + 3600),
    },
  });
  assert.equal(response.statusCode, 201, response.body);
  const intent = response.json() as Record<string, string>;
  const receipt = await send(KEYS.customer, vaultAddress, vaultAbi, "createAndLockOrder", [
    {
      intentId: intent.intentId,
      owner: intent.ownerAddress,
      recipientCommitment: intent.recipientCommitment,
      settlementAsset: intent.settlementAsset,
      maxDebitUsdc: BigInt(intent.maxDebitUsdc as string),
      maxFeeUsdc: BigInt(intent.maxFeeUsdc as string),
      minInrPaise: BigInt(intent.minInrPaise as string),
      riskPreference: 1,
      deadline: BigInt(intent.deadlineSeconds as string),
    },
  ]);
  const [consumed] = parseEventLogs({ abi: vaultAbi, logs: receipt.logs, eventName: "IntentConsumed" });
  assert.ok(consumed !== undefined, "IntentConsumed was not emitted");
  const orderId = (consumed.args as { orderId: Bytes32 }).orderId;
  return { orderId, recipientCommitment: intent.recipientCommitment as Bytes32 };
}

/**
 * Signs a settler quote and assigns it through POST /quotes/assign.
 *
 * Inputs:
 *   orderId - Order to assign.
 *   attempt - Attempt number.
 *   recipientCommitment - The order's commitment.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the route does not answer 201.
 */
async function assignQuote(orderId: Bytes32, attempt: bigint, recipientCommitment: Bytes32): Promise<void> {
  const quote: Quote = {
    orderId,
    attempt,
    settler: privateKeyToAccount(KEYS.settler).address as Address,
    recipientCommitment,
    settlementAsset: tokenAddress,
    principalUsdc: PRINCIPAL_USDC,
    feeUsdc: FEE_USDC,
    amountInrPaise: MIN_INR_PAISE,
    expiry: BigInt(Math.floor(Date.now() / 1000) + 3600),
    nonce: nonce++,
  };
  const signature = await sign({
    hash: hashQuote({ chainId: CHAIN_ID, verifyingContract: vaultAddress }, quote),
    privateKey: KEYS.settler,
    to: "hex",
  });
  const response = await app.inject({
    method: "POST",
    url: "/quotes/assign",
    headers: { authorization: `Bearer ${TOKEN}` },
    payload: { quote: quoteToJson(quote), signature },
  });
  assert.equal(response.statusCode, 201, response.body);
}

/**
 * Counts jobs for an order in one state.
 *
 * Inputs:
 *   orderId - Order id.
 *   kind - Job kind.
 *   state - Job state.
 *
 * Returns:
 *   The count.
 *
 * Errors: DatabaseError - If the query fails.
 */
async function jobCount(orderId: Bytes32, kind: string, state: string): Promise<number> {
  const result = await pool.query<{ n: string }>(
    "SELECT count(*) AS n FROM jobs WHERE order_id = $1 AND kind = $2 AND state = $3",
    [orderId, kind, state],
  );
  return Number(result.rows[0]?.n ?? 0);
}

describe("INT01 settlement on a local chain", { skip, timeout: 240_000 }, () => {
  before(async () => {
    anvil = spawn(ANVIL as string, ["--port", String(PORT), "--chain-id", CHAIN_ID.toString(), "--silent"], {
      stdio: "ignore",
    });
    // No block-number cache: the scheduler passes below run milliseconds
    // apart, and a cached head would hide blocks the observer must read.
    publicClient = createPublicClient({ transport: http(RPC), pollingInterval: 50, cacheTime: 0 });
    for (let attempt = 0; ; attempt += 1) {
      try {
        await publicClient.getChainId();
        break;
      } catch (error) {
        if (attempt > 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    const token = artifact("MockToken.sol", "MockToken");
    const registry = artifact("SettlerRegistry.sol", "SettlerRegistry");
    const vault = artifact("SettlementVault.sol", "SettlementVault");
    tokenAbi = token.abi;
    registryAbi = registry.abi;
    vaultAbi = vault.abi;
    const owner = privateKeyToAccount(KEYS.owner).address as Address;
    const deploy = async (built: { abi: Abi; bytecode: Hex }, args: unknown[]): Promise<{ address: Address; block: bigint }> => {
      const hash = await wallet(KEYS.owner).deployContract({ abi: built.abi, bytecode: built.bytecode, args, chain: null });
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      assert.ok(receipt.contractAddress, "deployment produced no address");
      return { address: receipt.contractAddress as Address, block: receipt.blockNumber };
    };
    tokenAddress = (await deploy(token, [])).address;
    registryAddress = (await deploy(registry, [tokenAddress, owner])).address;
    const deployedVault = await deploy(vault, [
      tokenAddress,
      registryAddress,
      owner,
      privateKeyToAccount(KEYS.coordinator).address,
      privateKeyToAccount(KEYS.attestor).address,
    ]);
    vaultAddress = deployedVault.address;
    await send(KEYS.owner, registryAddress, registryAbi, "setVault", [vaultAddress]);

    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    await send(KEYS.owner, tokenAddress, tokenAbi, "mint", [customer, DEPOSIT_USDC]);
    await send(KEYS.owner, tokenAddress, tokenAbi, "mint", [settler, DEPOSIT_USDC]);
    await send(KEYS.customer, tokenAddress, tokenAbi, "approve", [vaultAddress, DEPOSIT_USDC]);
    await send(KEYS.customer, vaultAddress, vaultAbi, "deposit", [DEPOSIT_USDC]);
    await send(KEYS.settler, registryAddress, registryAbi, "registerAgent", [
      keccak256(toHex("e2e-settler")),
      keccak256(toHex("e2e-settler-name")),
      settler,
    ]);
    await send(KEYS.settler, tokenAddress, tokenAbi, "approve", [registryAddress, DEPOSIT_USDC]);
    await send(KEYS.settler, registryAddress, registryAbi, "depositBond", [DEPOSIT_USDC / 2n]);
    await send(KEYS.settler, registryAddress, registryAbi, "setActive", [true]);

    schema = `payblo_e2e_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();
    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool);
    config = loadPersistenceConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      RECIPIENT_ENCRYPTION_KEY: "22".repeat(32),
      API_TOKENS: `${TOKEN}:customer:${customer}`,
      // The suite polls GET /orders/:id between passes; the default limit
      // of 60 a minute is for real callers, not this loop.
      RATE_LIMIT_PER_MINUTE: "100000",
    });

    chainConfig = {
      rpcUrl: RPC,
      chainId: CHAIN_ID,
      vaultAddress,
      startBlock: deployedVault.block,
      confirmations: 0n,
    };
    const chain: ChainDeps = { client: publicClient, config: chainConfig };

    const simulator = createCashfreeSimulator();
    const cashfree: CashfreeClient = {
      provider: simulator.provider,
      async initiateTransfer(request) {
        initiated.set(request.transferId, (initiated.get(request.transferId) ?? 0) + 1);
        const mode = forced.get(request.transferId);
        const result = await simulator.initiateTransfer(
          mode === "fail" ? { ...request, recipientVpa: `fail-${request.recipientVpa}` } : request,
        );
        if (mode === "crash-after-submit") {
          throw new Error("simulated crash after the provider accepted the transfer");
        }
        return result;
      },
      async getTransferStatus(transferId) {
        if (forced.get(transferId) === "unknown") {
          return { status: ProviderStatus.UNKNOWN, providerEventId: `forced-unknown:${transferId}` };
        }
        return simulator.getTransferStatus(transferId);
      },
    };
    const walletClient = wallet(KEYS.coordinator);
    const payout: PayoutDeps = {
      walletClient,
      publicClient,
      attestorPrivateKey: KEYS.attestor,
      attestorAddress: privateKeyToAccount(KEYS.attestor).address as Address,
      cashfreeClient: cashfree,
      chainId: CHAIN_ID,
      vaultAddress,
    };
    handlers = buildHandlers(chain, payout, null);
    app = buildApp({
      // Set E2E_LOG=1 to see the API's own request and error logs.
      logger: process.env.E2E_LOG === "1",
      deps: {
        pool,
        config,
        chain: { chainId: CHAIN_ID, vaultAddress },
        payout: {
          walletClient,
          publicClient,
          chainId: CHAIN_ID,
          vaultAddress,
          provider: cashfree.provider,
          webhookSecret: null,
        },
      },
    });
  });

  after(async () => {
    await app?.close();
    await pool?.end();
    if (schema !== undefined) {
      const teardown = createPool(TEST_DATABASE_URL, 2);
      await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await teardown.end();
    }
    anvil?.kill();
  });

  it("settles a payout end to end: intent, lock, assign, pay, attest, release", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    const before = await vaultBalances(customer);
    const settlerBefore = await tokenBalance(settler);

    const { orderId, recipientCommitment } = await lockOrder("payee@upi");
    await pumpUntil(orderId, OrderState.LOCKED);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - MAX_DEBIT_USDC,
      locked: before.locked + MAX_DEBIT_USDC,
    });

    await assignQuote(orderId, 1n, recipientCommitment);
    const view = await pumpUntil(orderId, OrderState.SETTLED);

    const onChain = await readOrder(publicClient, vaultAddress, orderId);
    assert.equal(onChain.state, OrderState.SETTLED);
    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1, "exactly one payout submitted");
    assert.equal(await tokenBalance(settler), settlerBefore + PRINCIPAL_USDC + FEE_USDC);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - PRINCIPAL_USDC - FEE_USDC,
      locked: before.locked,
    });
    const kinds = (view.receipts as Array<{ kind: string }>).map((receipt) => receipt.kind);
    for (const kind of ["OrderCreated", "QuoteAssigned", "PaymentInitiated", "ReconciliationStarted", "Settled"]) {
      assert.ok(kinds.includes(kind), `receipt ${kind} missing from ${kinds.join(",")}`);
    }
  });

  it("records a verified failure, then reopens and settles a second attempt once", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const before = await vaultBalances(customer);
    const { orderId, recipientCommitment } = await lockOrder("second@upi");
    forced.set(transferIdFor(orderId, 1n), "fail");
    await pumpUntil(orderId, OrderState.LOCKED);

    await assignQuote(orderId, 1n, recipientCommitment);
    const failed = await pumpUntil(orderId, OrderState.FINAL_FAILED);
    assert.equal(failed.order.terminalFailureVerified, true);
    assert.equal((await vaultBalances(customer)).locked, before.locked + MAX_DEBIT_USDC, "funds stay locked");

    await send(KEYS.customer, vaultAddress, vaultAbi, "reopenOrder", [orderId]);
    await pumpUntil(orderId, OrderState.LOCKED);
    await assignQuote(orderId, 2n, recipientCommitment);
    await pumpUntil(orderId, OrderState.SETTLED);

    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1);
    assert.equal(initiated.get(transferIdFor(orderId, 2n)), 1);
    assert.deepEqual(await vaultBalances(customer), {
      available: before.available - PRINCIPAL_USDC - FEE_USDC,
      locked: before.locked,
    });
  });

  it("does not resubmit a payout after a crash mid-effect; reconciliation settles it once", async () => {
    const { orderId, recipientCommitment } = await lockOrder("crash@upi");
    forced.set(transferIdFor(orderId, 1n), "crash-after-submit");
    await pumpUntil(orderId, OrderState.LOCKED);

    await assignQuote(orderId, 1n, recipientCommitment);
    await pumpUntil(orderId, OrderState.SETTLED);

    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1, "the payout was never resubmitted");
    assert.equal(await jobCount(orderId, "START_PAYOUT", "NEEDS_RECONCILIATION"), 1);
  });

  it("keeps funds locked while the provider status is unknown, with no release and no resubmission", async () => {
    const customer = privateKeyToAccount(KEYS.customer).address as Address;
    const settler = privateKeyToAccount(KEYS.settler).address as Address;
    const { orderId, recipientCommitment } = await lockOrder("unknown@upi");
    forced.set(transferIdFor(orderId, 1n), "unknown");
    await pumpUntil(orderId, OrderState.LOCKED);
    const lockedBefore = (await vaultBalances(customer)).locked;
    const settlerBefore = await tokenBalance(settler);

    await assignQuote(orderId, 1n, recipientCommitment);
    await pumpUntil(orderId, OrderState.PAYING);
    for (let index = 0; index < 6; index += 1) await pump();

    const onChain = await readOrder(publicClient, vaultAddress, orderId);
    assert.equal(onChain.state, OrderState.PAYING);
    const view = await orderView(orderId);
    assert.equal(view?.order.state, OrderState.PAYING);
    assert.equal((await vaultBalances(customer)).locked, lockedBefore);
    assert.equal(await tokenBalance(settler), settlerBefore);
    assert.equal(initiated.get(transferIdFor(orderId, 1n)), 1);
  });

  it("left no worker failures other than the one deliberate crash", () => {
    const unexpected = failures.filter(
      (tick) => !(tick.outcome === "failed" && tick.reason.includes("simulated crash")),
    );
    assert.deepEqual(unexpected, []);
  });
});
