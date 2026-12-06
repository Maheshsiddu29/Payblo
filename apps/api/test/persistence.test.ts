import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { type Address, type Bytes32, OrderState, ProtocolError, ProviderStatus } from "@payblo/shared";
import { buildApp } from "../src/app.ts";
import { type PersistenceConfig, loadPersistenceConfig } from "../src/config.ts";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import {
  IdempotencyConflictError,
  type IntentRequest,
  createIntent,
} from "../src/intents.ts";
import {
  JobKind,
  JobState,
  claimJob,
  enqueueJob,
  failJob,
  markEffectStarted,
  readJob,
  recoverExpiredLeases,
  resolveReconciliation,
} from "../src/jobs.ts";
import {
  DuplicateAttemptError,
  OrderIdentityMismatchError,
  applyChainObservation,
  listOrderAttemptsByState,
  readOrderForPayout,
  recordAttempt,
  recordProviderEvent,
  recordUnresolvedObservation,
} from "../src/orders.ts";
import { DuplicateQuoteError, recordQuote, readQuote } from "../src/quotes.ts";
import { providerRefHashFor, transferIdFor } from "../src/providers/cashfree.ts";
import { readCursor } from "../src/chain/observer.ts";
import { runOnce } from "../src/worker.ts";
import type { JobHandler } from "../src/worker.ts";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { sign, privateKeyToAddress } from "viem/accounts";
import { type Quote, hashQuote } from "@payblo/shared";

/**
 * These tests need a real PostgreSQL. They verify row locking, unique
 * constraints and lease recovery, none of which can be checked against a
 * stub. Set TEST_DATABASE_URL to a scratch database; the suite creates its
 * own schema and drops it afterwards, so it never touches tables it did not
 * create.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set, so the persistence suite cannot run"
    : false;

const KEY_HEX = "11".repeat(32);
const TOKEN = "a".repeat(32);
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const OTHER_OWNER = "0x9999999999999999999999999999999999999999" as Address;
const ASSET = "0x2222222222222222222222222222222222222222" as Address;
const SETTLER = "0x3333333333333333333333333333333333333333" as Address;
const VAULT = "0x4444444444444444444444444444444444444444" as Address;

let pool: Pool;
let schema: string;
let config: PersistenceConfig;

/**
 * Builds persistence settings for the suite.
 *
 * Inputs:
 *   overrides - Environment values to replace.
 *
 * Returns:
 *   The settings, with two callers so owner scoping can be tested.
 *
 * Errors: None.
 */
function testConfig(overrides: Record<string, string> = {}): PersistenceConfig {
  return loadPersistenceConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    RECIPIENT_ENCRYPTION_KEY: KEY_HEX,
    API_TOKENS: `${TOKEN}:demo:${OWNER},${"b".repeat(32)}:other:${OTHER_OWNER}`,
    ...overrides,
  });
}

/**
 * Builds a valid intent request.
 *
 * Inputs:
 *   overrides - Fields to replace.
 *
 * Returns:
 *   A request body.
 *
 * Errors: None.
 */
function intentRequest(overrides: Partial<IntentRequest> = {}): IntentRequest {
  return {
    idempotencyKey: `key-${randomBytes(6).toString("hex")}`,
    recipient: "payee@upi",
    settlementAsset: ASSET,
    maxDebitUsdc: "1000000",
    maxFeeUsdc: "10000",
    minInrPaise: "8000000",
    riskPreference: "BALANCED",
    deadlineSeconds: "4000000000",
    ...overrides,
  };
}

/** A fresh 32-byte hex value. */
function hex32(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}`;
}

/** Current unix seconds. */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/**
 * Creates an intent and the on-chain order that belongs to it.
 *
 * Inputs:
 *   caller - Owner the intent belongs to.
 *
 * Returns:
 *   The intent id and the order id now recorded in the projection.
 *
 * Errors:
 *   ProtocolError - If the generated request is invalid.
 */
async function createIntentWithOrder(
  caller: { ownerId: string; ownerAddress: Address } = { ownerId: "demo", ownerAddress: OWNER },
): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const { record } = await createIntent(pool, config, caller, intentRequest(), nowSeconds());
  const orderId = hex32();
  await withTransaction(pool, (client) =>
    applyChainObservation(client, {
      chainId: 296n,
      txHash: hex32(),
      logIndex: 0,
      blockNumber: 1n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "OrderCreated",
      orderId,
      intentId: record.intentId,
      ownerAddress: caller.ownerAddress,
      vaultAddress: VAULT,
      state: OrderState.LOCKED,
      attempt: 0n,
      settlerAddress: null,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: false,
    }),
  );
  return { intentId: record.intentId, orderId };
}

/**
 * Creates an intent and order, then advances it to ASSIGNED with attempt 1
 * and SETTLER bound, as a real QuoteAssigned observation would.
 *
 * Inputs:
 *   caller - Owner the intent belongs to.
 *
 * Returns:
 *   The intent and order id, now in ASSIGNED.
 *
 * Errors:
 *   ProtocolError - If the generated request is invalid.
 */
async function createAssignedOrder(
  caller: { ownerId: string; ownerAddress: Address } = { ownerId: "demo", ownerAddress: OWNER },
): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const { intentId, orderId } = await createIntentWithOrder(caller);
  await withTransaction(pool, (client) =>
    applyChainObservation(client, {
      chainId: 296n,
      txHash: hex32(),
      logIndex: 0,
      blockNumber: 2n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "QuoteAssigned",
      orderId,
      intentId,
      ownerAddress: caller.ownerAddress,
      vaultAddress: VAULT,
      state: OrderState.ASSIGNED,
      attempt: 1n,
      settlerAddress: SETTLER,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: true,
    }),
  );
  return { intentId, orderId };
}

/**
 * Builds a Quote for one assigned order, with a well-formed but not
 * cryptographically verified signature: recordQuote stores what it is given
 * and leaves verifying the signer to buildAssignQuoteCall, which is already
 * tested separately against real signatures.
 *
 * Inputs:
 *   orderId - Order the quote assigns.
 *   overrides - Fields to replace.
 *
 * Returns:
 *   The quote and a signature shaped like a real one.
 *
 * Errors: None.
 */
function quoteFor(orderId: Bytes32, overrides: Partial<Quote> = {}): { quote: Quote; signature: `0x${string}` } {
  const quote: Quote = {
    orderId,
    attempt: 1n,
    settler: SETTLER,
    recipientCommitment: hex32(),
    settlementAsset: ASSET,
    principalUsdc: 1_000_000n,
    feeUsdc: 10_000n,
    amountInrPaise: 8_000_000n,
    expiry: nowSeconds() + 3600n,
    nonce: BigInt(Math.floor(Math.random() * 1_000_000_000)),
    ...overrides,
  };
  return { quote, signature: `0x${"cd".repeat(65)}` };
}

const WEBHOOK_SECRET = "sandbox-client-secret-for-tests";

/**
 * Signs a webhook body the way Cashfree does, for the webhook route tests.
 *
 * Inputs:
 *   rawBody - Exact body to send.
 *   timestamp - Value for x-webhook-timestamp.
 *
 * Returns:
 *   Headers carrying the timestamp and a valid signature.
 *
 * Errors: None.
 */
function signedWebhookHeaders(rawBody: string, timestamp = "1733450000000"): Record<string, string> {
  const signature = createHmac("sha256", WEBHOOK_SECRET).update(timestamp + rawBody).digest("base64");
  return {
    "content-type": "application/json",
    "x-webhook-timestamp": timestamp,
    "x-webhook-signature": signature,
  };
}

const QUOTE_SETTLER_KEY = `0x${"ee".repeat(32)}` as `0x${string}`;

/**
 * Builds a Quote for one order, actually signed by QUOTE_SETTLER_KEY over
 * its EIP-712 digest, for the route tests that relay through
 * buildAssignQuoteCall and need a signature that recovers correctly.
 *
 * Inputs:
 *   orderId - Order the quote assigns.
 *   domain - chainId and verifyingContract to sign against.
 *   overrides - Fields to replace before signing.
 *
 * Returns:
 *   The quote, signed with settler set to QUOTE_SETTLER_KEY's address.
 *
 * Errors: None.
 */
async function signedQuoteFor(
  orderId: Bytes32,
  domain: { chainId: bigint; verifyingContract: Address },
  overrides: Partial<Quote> = {},
): Promise<{ quote: Quote; signature: `0x${string}` }> {
  const { quote: base } = quoteFor(orderId, {
    settler: privateKeyToAddress(QUOTE_SETTLER_KEY) as Address,
    ...overrides,
  });
  const digest = hashQuote(domain, base);
  const signature = await sign({ hash: digest, privateKey: QUOTE_SETTLER_KEY, to: "hex" });
  return { quote: base, signature };
}

/**
 * Builds a fake payout dependency for POST /quotes/assign: a wallet client
 * that records what it was sent and returns a fixed hash, and a public
 * client that reports it was mined. Never touches a real RPC endpoint.
 *
 * Inputs:
 *   domain - chainId and vaultAddress to report as this payout's target.
 *
 * Returns:
 *   payout - What ApiDeps.payout needs.
 *   sentTransactions - Every argument sendTransaction was called with.
 *
 * Errors: None.
 */
function fakePayout(
  domain: { chainId: bigint; vaultAddress: Address },
  webhookSecret: string | null = WEBHOOK_SECRET,
): {
  payout: {
    walletClient: WalletClient<Transport, Chain | undefined, Account>;
    publicClient: PublicClient;
    chainId: bigint;
    vaultAddress: Address;
    provider: "cashfree" | "cashfree-simulator";
    webhookSecret: string | null;
  };
  sentTransactions: unknown[];
} {
  const sentTransactions: unknown[] = [];
  const walletClient = {
    sendTransaction: async (args: unknown) => {
      sentTransactions.push(args);
      return hex32();
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  const publicClient = {
    waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 7n }),
  } as unknown as PublicClient;
  return {
    payout: {
      walletClient,
      publicClient,
      chainId: domain.chainId,
      vaultAddress: domain.vaultAddress,
      provider: webhookSecret === null ? "cashfree-simulator" : "cashfree",
      webhookSecret,
    },
    sentTransactions,
  };
}

/**
 * Forces a claimed job's lease to look expired.
 *
 * A restart is indistinguishable from a lease that ran out, so expiring the
 * lease directly is how the restart path is exercised without sleeping.
 *
 * Inputs:
 *   jobId - Job to expire.
 *
 * Returns: nothing.
 *
 * Errors: None specific.
 */
async function expireLease(jobId: string): Promise<void> {
  await pool.query(
    "UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1::bigint",
    [jobId],
  );
}


/**
 * Returns the claim token of a job a test has just claimed.
 *
 * Inputs:
 *   job - A job returned by claimJob or readJob while CLAIMED, or null.
 *
 * Returns:
 *   The claim token.
 *
 * Errors:
 *   AssertionError - If there is no job or it carries no token.
 */
function tokenOf(job: { claimToken: string | null } | null | undefined): string {
  assert.ok(job !== null && job !== undefined, "expected a job");
  assert.ok(job.claimToken !== null, "a claimed job must carry its claim token");
  return job.claimToken;
}

describe("persistence", { skip }, () => {
  before(async () => {
    schema = `payblo_test_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();

    pool = createPool(TEST_DATABASE_URL, 10, schema);
    const applied = await runMigrations(pool);
    assert.deepEqual(applied, [
      "001_init.sql",
      "002_chain_cursor.sql",
      "003_claim_fencing.sql",
      "004_monotonic_projection.sql",
    ]);
    config = testConfig();
  });

  after(async () => {
    await pool.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  it("applies migrations once and reports nothing outstanding on a second run", async () => {
    assert.deepEqual(await runMigrations(pool), []);
  });

  it("rejects a fraction or an out-of-range amount instead of rounding it", async () => {
    // NUMERIC(78, 0) would round 1.5 to 2 before the check ran, which would
    // silently increase a debit, and it would admit 78-digit values above
    // uint256 max. The domain must refuse all of those.
    const refused = [
      "-1",
      "1.5",
      "0.0001",
      // uint256 max plus one.
      "115792089237316195423570985008687907853269984665640564039457584007913129639936",
    ];
    for (const value of refused) {
      await assert.rejects(
        () => pool.query(`SELECT (${value})::uint256`),
        /uint256/,
        `${value} must be refused by the uint256 domain`,
      );
    }

    const uint256Max =
      "115792089237316195423570985008687907853269984665640564039457584007913129639935";
    const accepted = await pool.query<{ value: string }>(
      `SELECT (${uint256Max})::uint256::text AS value`,
    );
    assert.equal(accepted.rows[0]?.value, uint256Max);
  });

  it("returns the same intent when one idempotency key is replayed", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();

    const first = await createIntent(pool, config, caller, request, nowSeconds());
    const second = await createIntent(pool, config, caller, request, nowSeconds());

    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.equal(second.record.intentId, first.record.intentId);

    const count = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM intents WHERE owner_id = $1 AND idempotency_key = $2",
      [caller.ownerId, request.idempotencyKey],
    );
    assert.equal(count.rows[0]?.total, "1");
  });

  it("rejects one idempotency key reused for a different payout", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();
    await createIntent(pool, config, caller, request, nowSeconds());

    await assert.rejects(
      () =>
        createIntent(
          pool,
          config,
          caller,
          { ...request, maxDebitUsdc: "2000000" },
          nowSeconds(),
        ),
      IdempotencyConflictError,
    );
  });

  it("creates exactly one intent when duplicate requests arrive concurrently", async () => {
    const caller = { ownerId: "demo", ownerAddress: OWNER };
    const request = intentRequest();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        createIntent(pool, config, caller, request, nowSeconds()),
      ),
    );

    const ids = new Set(results.map((result) => result.record.intentId));
    assert.equal(ids.size, 1, "concurrent duplicates must resolve to one intent");
    assert.equal(results.filter((result) => !result.replayed).length, 1);

    const count = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM intents WHERE owner_id = $1 AND idempotency_key = $2",
      [caller.ownerId, request.idempotencyKey],
    );
    assert.equal(count.rows[0]?.total, "1");
  });

  it("refuses a request that would pass the owner's daily cap", async () => {
    const caller = { ownerId: "capped", ownerAddress: OWNER };
    const capped = testConfig({ MAX_DAILY_DEBIT_USDC: "1500000" });

    await createIntent(pool, capped, caller, intentRequest(), nowSeconds());

    await assert.rejects(
      () => createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "BUDGET_EXCEEDED",
    );
  });

  it("lets only one of two concurrent requests through a cap that fits one", async () => {
    const caller = { ownerId: `race-${randomBytes(4).toString("hex")}`, ownerAddress: OWNER };
    const capped = testConfig({ MAX_DAILY_DEBIT_USDC: "1000000" });

    const results = await Promise.allSettled([
      createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
      createIntent(pool, capped, caller, intentRequest(), nowSeconds()),
    ]);

    const accepted = results.filter((result) => result.status === "fulfilled");
    const refused = results.filter((result) => result.status === "rejected");
    assert.equal(accepted.length, 1, "the cap must admit exactly one");
    assert.equal(refused.length, 1);
  });

  it("records an attempt number once per order", async () => {
    const { orderId } = await createIntentWithOrder();

    await recordAttempt(pool, { orderId, attemptNumber: 1n, settlerAddress: SETTLER });
    await assert.rejects(
      () => recordAttempt(pool, { orderId, attemptNumber: 1n, settlerAddress: SETTLER }),
      DuplicateAttemptError,
    );

    // The next attempt is accepted, so a reroute is still possible.
    await recordAttempt(pool, { orderId, attemptNumber: 2n, settlerAddress: SETTLER });

    await assert.rejects(
      () => recordAttempt(pool, { orderId, attemptNumber: 0n, settlerAddress: SETTLER }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "ATTEMPT_NOT_INCREASING",
    );
  });

  it("refuses to reuse a provider reference on another attempt or order", async () => {
    const first = await createIntentWithOrder();
    const second = await createIntentWithOrder();
    const providerRefHash = hex32();

    await recordAttempt(pool, {
      orderId: first.orderId,
      attemptNumber: 1n,
      settlerAddress: SETTLER,
      providerRefHash,
    });

    await assert.rejects(
      () =>
        recordAttempt(pool, {
          orderId: first.orderId,
          attemptNumber: 2n,
          settlerAddress: SETTLER,
          providerRefHash,
        }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "DUPLICATE_PROVIDER_REF",
    );

    await assert.rejects(
      () =>
        recordAttempt(pool, {
          orderId: second.orderId,
          attemptNumber: 1n,
          settlerAddress: SETTLER,
          providerRefHash,
        }),
      (error: unknown) =>
        error instanceof ProtocolError && error.code === "DUPLICATE_PROVIDER_REF",
    );
  });

  it("applies one chain log once even when it is observed twice", async () => {
    const { intentId, orderId } = await createIntentWithOrder();
    const txHash = hex32();

    const observation = {
      chainId: 296n,
      txHash,
      logIndex: 3,
      blockNumber: 2n,
      blockHash: hex32(),
      txIndex: 0,
      kind: "QuoteAssigned",
      orderId,
      intentId,
      ownerAddress: OWNER,
      vaultAddress: VAULT,
      state: OrderState.ASSIGNED,
      attempt: 1n,
      settlerAddress: SETTLER,
      providerRefHash: null,
      providerStatus: ProviderStatus.NONE,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: true,
      setsProviderRefHash: true,
      recordsAttempt: true,
    } as const;

    const first = await withTransaction(pool, (client) =>
      applyChainObservation(client, observation),
    );
    const second = await withTransaction(pool, (client) =>
      applyChainObservation(client, observation),
    );

    assert.equal(first.applied, true);
    assert.equal(second.applied, false);

    const receipts = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM chain_receipts WHERE order_id = $1",
      [orderId],
    );
    // One for the OrderCreated in the helper, one for this log.
    assert.equal(receipts.rows[0]?.total, "2");

    const order = await pool.query<{ state: string; attempt: string }>(
      "SELECT state, attempt::text AS attempt FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "ASSIGNED");
    assert.equal(order.rows[0]?.attempt, "1");
  });

  it("rejects a stale observation instead of moving the projection backward", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 5n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    // A log from block 2, earlier than the block 5 state already applied: a
    // reorg replaying history, or a batch processed out of order, not a new
    // effect. Reported as a fresh log (a different transaction hash), so the
    // receipt insert itself does not reject it; only the order update must.
    const stale = await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "AssignmentInvalidated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.LOCKED,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: false,
        setsSettler: true,
        setsProviderRefHash: false,
        recordsAttempt: false,
      }),
    );
    assert.equal(stale.applied, false);

    const order = await pool.query<{ state: string; settler_address: string }>(
      "SELECT state, settler_address FROM orders WHERE order_id = $1",
      [orderId],
    );
    // The block 5 state survives untouched; the stale log never moved it
    // back to LOCKED or cleared its settler.
    assert.equal(order.rows[0]?.state, "ASSIGNED");
    assert.equal(order.rows[0]?.settler_address, SETTLER);
  });

  it("preserves the settler through PaymentInitiated instead of erasing it", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const providerRefHash = hex32();
    // PaymentInitiated's own ABI names no settler; this is the bug the
    // remediation closed: a blind update would have set settler_address to
    // null here.
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "PaymentInitiated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.PAYING,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash,
        providerStatus: ProviderStatus.INITIATED,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: false,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const order = await pool.query<{ state: string; settler_address: string }>(
      "SELECT state, settler_address FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "PAYING");
    assert.equal(order.rows[0]?.settler_address, SETTLER);

    // The attempt row carries the provider reference PaymentInitiated bound,
    // and the settler QuoteAssigned bound, atomically with the projection.
    const attempt = await pool.query<{ settler_address: string; provider_ref_hash: string }>(
      "SELECT settler_address, provider_ref_hash FROM attempts WHERE order_id = $1 AND attempt_number = 1",
      [orderId],
    );
    assert.equal(attempt.rows[0]?.settler_address, SETTLER);
    assert.equal(attempt.rows[0]?.provider_ref_hash, providerRefHash);
  });

  it("preserves the attempt number through OrderCancelled instead of resetting it to zero", async () => {
    const { intentId, orderId } = await createIntentWithOrder();

    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 2n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "QuoteAssigned",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.ASSIGNED,
        attempt: 1n,
        settlerAddress: SETTLER,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: true,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    // OrderCancelled's own ABI names no attempt at all; a blind update would
    // have reset it to zero.
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "OrderCancelled",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.CANCELLED,
        attempt: 0n,
        settlerAddress: null,
        providerRefHash: null,
        providerStatus: ProviderStatus.NONE,
        terminalFailureVerified: false,
        setsAttempt: false,
        setsSettler: false,
        setsProviderRefHash: false,
        recordsAttempt: false,
      }),
    );

    const order = await pool.query<{ state: string; attempt: string }>(
      "SELECT state, attempt::text AS attempt FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.state, "CANCELLED");
    assert.equal(order.rows[0]?.attempt, "1");
  });

  it("refuses an observation whose owner, intent, chain or vault disagrees with what is recorded", async () => {
    const { intentId, orderId } = await createIntentWithOrder();
    const otherIntent = await createIntentWithOrder({ ownerId: "other", ownerAddress: OTHER_OWNER });

    await assert.rejects(
      () =>
        withTransaction(pool, (client) =>
          applyChainObservation(client, {
            chainId: 296n,
            txHash: hex32(),
            logIndex: 0,
            blockNumber: 2n,
            blockHash: hex32(),
            txIndex: 0,
            kind: "QuoteAssigned",
            orderId,
            // Same order id, but the intent a second, unrelated order
            // belongs to: must never silently relink an existing order.
            intentId: otherIntent.intentId,
            ownerAddress: OWNER,
            vaultAddress: VAULT,
            state: OrderState.ASSIGNED,
            attempt: 1n,
            settlerAddress: SETTLER,
            providerRefHash: null,
            providerStatus: ProviderStatus.NONE,
            terminalFailureVerified: false,
            setsAttempt: true,
            setsSettler: true,
            setsProviderRefHash: true,
            recordsAttempt: true,
          }),
        ),
      OrderIdentityMismatchError,
    );

    const order = await pool.query<{ intent_id: string; state: string }>(
      "SELECT intent_id, state FROM orders WHERE order_id = $1",
      [orderId],
    );
    assert.equal(order.rows[0]?.intent_id, intentId);
    assert.equal(order.rows[0]?.state, "LOCKED");
  });

  it("queues one job per dedupe key", async () => {
    const { intentId } = await createIntentWithOrder();
    const dedupeKey = `observe:${intentId}`;

    const first = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey, intentId });
    const second = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey, intentId });

    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(second.jobId, first.jobId);
  });

  it("never hands one job to two workers", async () => {
    const dedupeKey = `single:${randomBytes(6).toString("hex")}`;
    await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    const claims = await Promise.all([
      claimJob(pool, "worker-a", 30),
      claimJob(pool, "worker-b", 30),
      claimJob(pool, "worker-c", 30),
    ]);

    const claimed = claims.filter((job) => job !== null && job.dedupeKey === dedupeKey);
    assert.equal(claimed.length, 1, "exactly one worker may hold the job");
  });

  it("returns an unstarted job to pending after a restart", async () => {
    const dedupeKey = `unstarted:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    const claimed = await claimJob(pool, "worker-that-died", 30);
    assert.equal(claimed?.jobId, jobId);
    await expireLease(jobId);

    const recovered = await recoverExpiredLeases(pool);
    assert.equal(recovered.returnedToPending >= 1, true);

    const job = await readJob(pool, jobId);
    assert.equal(job?.state, JobState.PENDING);
    assert.equal(job?.effectStarted, false);

    // It is runnable again, because nothing external had happened.
    const reclaimed = await claimJob(pool, "worker-b", 30);
    assert.equal(reclaimed?.jobId, jobId);
  });

  it("quarantines a job whose effect had started and never resends it", async () => {
    const dedupeKey = `started:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "START_PAYOUT", dedupeKey });

    const died = await claimJob(pool, "worker-that-died", 30);
    assert.equal(await markEffectStarted(pool, jobId, tokenOf(died)), true);
    await expireLease(jobId);

    const recovered = await recoverExpiredLeases(pool);
    assert.equal(recovered.quarantined >= 1, true);

    const job = await readJob(pool, jobId);
    assert.equal(job?.state, JobState.NEEDS_RECONCILIATION);
    assert.equal(job?.effectStarted, true);

    // The crucial property: a job that may already have moved money is not
    // runnable, so nothing resends the payout.
    const claims: (string | null)[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const claimed = await claimJob(pool, "worker-b", 30);
      claims.push(claimed?.jobId ?? null);
    }
    assert.equal(claims.includes(jobId), false, "a quarantined job must not be claimable");
  });

  it("closes a quarantined job only through reconciliation", async () => {
    const dedupeKey = `reconcile:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "START_PAYOUT", dedupeKey });
    await claimJob(pool, "worker-a", 30);
    const held = await readJob(pool, jobId);
    await markEffectStarted(pool, jobId, tokenOf(held));
    await expireLease(jobId);
    await recoverExpiredLeases(pool);

    assert.equal(
      await resolveReconciliation(pool, jobId, "DONE", "provider confirmed the transfer"),
      true,
    );
    assert.equal((await readJob(pool, jobId))?.state, JobState.DONE);
    // A second resolution changes nothing, so a replayed reconciliation is safe.
    assert.equal(await resolveReconciliation(pool, jobId, "FAILED", "late"), false);
    await assert.rejects(
      () => resolveReconciliation(pool, jobId, "RETRY" as "DONE", "x"),
      /DONE or FAILED/,
    );
  });

  it("retries a handler that failed before its effect started", async () => {
    const dedupeKey = `retry:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "OBSERVE_ORDER",
      dedupeKey,
      maxAttempts: 3,
    });

    await claimJob(pool, "worker-a", 30);
    assert.equal(await failJob(pool, jobId, tokenOf(await readJob(pool, jobId)), "read timed out"), JobState.PENDING);

    const job = await readJob(pool, jobId);
    assert.equal(job?.attemptsMade, 1);
    assert.equal(job?.lastError, "read timed out");
  });

  it("stops retrying once the attempt budget is spent", async () => {
    const dedupeKey = `budget:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "OBSERVE_ORDER",
      dedupeKey,
      maxAttempts: 1,
    });

    await claimJob(pool, "worker-a", 30);
    assert.equal(await failJob(pool, jobId, tokenOf(await readJob(pool, jobId)), "still failing"), JobState.FAILED);
    assert.equal((await readJob(pool, jobId))?.state, JobState.FAILED);
  });

  it("quarantines rather than retries a handler that failed after its effect", async () => {
    const dedupeKey = `after:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, {
      kind: "START_PAYOUT",
      dedupeKey,
      maxAttempts: 5,
    });

    const claimed = await claimJob(pool, "worker-a", 30);
    await markEffectStarted(pool, jobId, tokenOf(claimed));
    assert.equal(
      await failJob(pool, jobId, tokenOf(claimed), "provider connection dropped"),
      JobState.NEEDS_RECONCILIATION,
    );
  });

  it("runs a handler through the worker and marks the job done", async () => {
    const dedupeKey = `handled:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "OBSERVE_ORDER", dedupeKey });

    let sawLease = false;
    const handlers: Record<string, JobHandler> = {
      OBSERVE_ORDER: async (_job, context) => {
        sawLease = await context.beginEffect();
      },
    };

    const tick = await runOnce({ pool, config, handlers, workerId: "worker-a" });
    assert.equal(tick.outcome, "completed");
    assert.equal(sawLease, true);
    assert.equal((await readJob(pool, jobId))?.state, JobState.DONE);
  });

  it("fails a job whose kind has no handler instead of treating it as done", async () => {
    const dedupeKey = `unhandled:${randomBytes(6).toString("hex")}`;
    const { jobId } = await enqueueJob(pool, { kind: "NOT_REGISTERED", dedupeKey });

    const tick = await runOnce({ pool, config, handlers: {}, workerId: "worker-a" });
    assert.equal(tick.outcome, "failed");
    const job = await readJob(pool, jobId);
    assert.notEqual(job?.state, JobState.DONE);
    assert.match(job?.lastError ?? "", /No handler is registered/);
  });

  it("reports ready once the schema is current", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const ready = await app.inject({ method: "GET", url: "/readyz" });
      assert.equal(ready.statusCode, 200);
      assert.equal(ready.json().status, "ready");
      assert.equal(typeof ready.json().jobs, "object");
      assert.equal(typeof ready.json().unresolvedObservations, "number");
      assert.equal(ready.json().observer, null);
    } finally {
      await app.close();
    }
  });

  it("reports observer lag and unresolved reconciliation work once a vault is configured", async () => {
    const chainId = 296n;
    const vaultAddress = `0x${"e1".repeat(20)}` as Address;
    await recordUnresolvedObservation(pool, {
      chainId,
      txHash: `0x${randomBytes(32).toString("hex")}` as Bytes32,
      logIndex: 0,
      kind: "OrderCreated",
      orderId: null,
      reason: "No IntentConsumed log in this range named this order",
    });
    await withTransaction(pool, (tx) => readCursor(tx, chainId, vaultAddress, 10n));

    const app = buildApp({ deps: { pool, config, chain: { chainId, vaultAddress } } });
    try {
      const before = await app.inject({ method: "GET", url: "/readyz" });
      const body = before.json();
      assert.equal(body.status, "ready");
      assert.ok(body.unresolvedObservations >= 1);
      assert.equal(body.observer.chainId, chainId.toString());
      assert.equal(body.observer.vaultAddress, vaultAddress);
      assert.equal(body.observer.lastScannedBlock, "9");
      assert.equal(typeof body.observer.lastAdvancedAt, "string");
    } finally {
      await app.close();
    }
  });

  it("accepts an intent over HTTP and reads it back without the recipient", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const request = intentRequest();
      const created = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: request,
      });
      assert.equal(created.statusCode, 201);
      const body = created.json();
      assert.equal(body.replayed, false);
      assert.equal(body.orderId, null);
      // Amounts cross the wire as canonical decimal strings, never numbers.
      assert.equal(body.maxDebitUsdc, "1000000");

      const replay = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: request,
      });
      assert.equal(replay.statusCode, 200);
      assert.equal(replay.json().intentId, body.intentId);

      const read = await app.inject({
        method: "GET",
        url: `/orders/${body.intentId}`,
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(read.statusCode, 200);
      const view = read.json();
      assert.equal(view.order, null);
      assert.equal(view.intent.intentId, body.intentId);
      assert.equal(JSON.stringify(view).includes("payee@upi"), false);

      // Another owner's token must not reveal that the id exists.
      const foreign = await app.inject({
        method: "GET",
        url: `/orders/${body.intentId}`,
        headers: { authorization: `Bearer ${"b".repeat(32)}` },
      });
      assert.equal(foreign.statusCode, 404);

      const anonymous = await app.inject({ method: "GET", url: `/orders/${body.intentId}` });
      assert.equal(anonymous.statusCode, 401);
    } finally {
      await app.close();
    }
  });

  it("rejects an invalid intent body with a protocol code, not a 500", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const bad = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: intentRequest({ maxDebitUsdc: "0" }),
      });
      assert.equal(bad.statusCode, 422);
      assert.equal(bad.json().error, "BUDGET_EXCEEDED");

      const malformed = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: intentRequest({ maxDebitUsdc: "01" }),
      });
      assert.equal(malformed.statusCode, 422);
      assert.equal(malformed.json().error, "AMOUNT_FORMAT");

      const notAnObject = await app.inject({
        method: "POST",
        url: "/intents",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        payload: "[]",
      });
      assert.equal(notAnObject.statusCode, 400);
    } finally {
      await app.close();
    }
  });

  it("refuses an order id that is not 32 bytes", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const response = await app.inject({
        method: "GET",
        url: "/orders/0x1234",
        headers: { authorization: `Bearer ${TOKEN}` },
      });
      assert.equal(response.statusCode, 422);
      assert.equal(response.json().error, "INVALID_ADDRESS");
    } finally {
      await app.close();
    }
  });

  it("persists a quote and reads back its economics by order and attempt", async () => {
    const { orderId } = await createAssignedOrder();
    const { quote, signature } = quoteFor(orderId);
    const domain = { chainId: 296n, verifyingContract: VAULT };

    await recordQuote(pool, domain, quote, signature);

    const record = await readQuote(pool, orderId, 1n);
    assert.ok(record !== null);
    assert.equal(record.settlerAddress, SETTLER);
    assert.equal(record.principalUsdc, quote.principalUsdc);
    assert.equal(record.feeUsdc, quote.feeUsdc);
    assert.equal(record.amountInrPaise, quote.amountInrPaise);
  });

  it("returns null from readQuote when no quote was ever assigned for that attempt", async () => {
    const { orderId } = await createAssignedOrder();
    const record = await readQuote(pool, orderId, 2n);
    assert.equal(record, null);
  });

  it("rejects recording the same signed quote twice", async () => {
    const { orderId } = await createAssignedOrder();
    const { quote, signature } = quoteFor(orderId);
    const domain = { chainId: 296n, verifyingContract: VAULT };

    await recordQuote(pool, domain, quote, signature);
    await assert.rejects(() => recordQuote(pool, domain, quote, signature), DuplicateQuoteError);
  });

  it("records a payout-provider event once and ignores a repeat of the same provider event id", async () => {
    const providerRefHash = hex32();
    const event = {
      provider: "cashfree",
      providerEventId: `evt-${randomBytes(6).toString("hex")}`,
      providerRefHash,
      providerStatus: ProviderStatus.INITIATED,
      payloadDigest: hex32(),
    };

    await recordProviderEvent(pool, event);
    // A duplicate read (e.g. a retried webhook) must be a no-op, not a
    // second row or a thrown unique-violation.
    await recordProviderEvent(pool, event);

    const rows = await pool.query<{ total: string }>(
      "SELECT count(*)::text AS total FROM provider_events WHERE provider_event_id = $1",
      [event.providerEventId],
    );
    assert.equal(rows.rows[0]?.total, "1");
  });

  it("reads an order for payout with its sealed recipient and invariant fields", async () => {
    const { intentId, orderId } = await createAssignedOrder();

    const order = await readOrderForPayout(pool, orderId);
    assert.ok(order !== null);
    assert.equal(order.orderId, orderId);
    assert.equal(order.intentId, intentId);
    assert.equal(order.state, OrderState.ASSIGNED);
    assert.equal(order.attempt, 1n);
    assert.equal(order.settlerAddress, SETTLER);
    assert.equal(order.settlementAsset, ASSET);
    assert.ok(Buffer.isBuffer(order.sealedRecipient.ciphertext));
    assert.ok(order.sealedRecipient.ciphertext.length > 0);
  });

  it("returns null from readOrderForPayout for an order id that does not exist", async () => {
    const order = await readOrderForPayout(pool, hex32());
    assert.equal(order, null);
  });

  it("lists only the orders currently in the requested state", async () => {
    const { orderId: assignedOrderId } = await createAssignedOrder();
    const { orderId: lockedOrderId } = await createIntentWithOrder();

    const assigned = await listOrderAttemptsByState(pool, OrderState.ASSIGNED);
    assert.ok(assigned.some((entry) => entry.orderId === assignedOrderId && entry.attempt === 1n));
    assert.ok(!assigned.some((entry) => entry.orderId === lockedOrderId));

    const locked = await listOrderAttemptsByState(pool, OrderState.LOCKED);
    assert.ok(locked.some((entry) => entry.orderId === lockedOrderId));
    assert.ok(!locked.some((entry) => entry.orderId === assignedOrderId));
  });

  it("answers 503 for POST /quotes/assign when no payout provider is configured", async () => {
    const app = buildApp({ deps: { pool, config } });
    try {
      const { orderId } = await createIntentWithOrder();
      const domain = { chainId: 296n, verifyingContract: VAULT };
      const { quote, signature } = await signedQuoteFor(orderId, domain);

      const response = await app.inject({
        method: "POST",
        url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          quote: {
            ...quote,
            attempt: quote.attempt.toString(),
            principalUsdc: quote.principalUsdc.toString(),
            feeUsdc: quote.feeUsdc.toString(),
            amountInrPaise: quote.amountInrPaise.toString(),
            expiry: quote.expiry.toString(),
            nonce: quote.nonce.toString(),
          },
          signature,
        },
      });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error, "PAYOUT_NOT_CONFIGURED");
    } finally {
      await app.close();
    }
  });

  it("relays, persists and enqueues START_PAYOUT for a validly signed quote", async () => {
    const { orderId } = await createIntentWithOrder();
    const domain = { chainId: 296n, verifyingContract: VAULT };
    const { payout, sentTransactions } = fakePayout({ chainId: domain.chainId, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const { quote, signature } = await signedQuoteFor(orderId, domain);

      const response = await app.inject({
        method: "POST",
        url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          quote: {
            ...quote,
            attempt: quote.attempt.toString(),
            principalUsdc: quote.principalUsdc.toString(),
            feeUsdc: quote.feeUsdc.toString(),
            amountInrPaise: quote.amountInrPaise.toString(),
            expiry: quote.expiry.toString(),
            nonce: quote.nonce.toString(),
          },
          signature,
        },
      });

      assert.equal(response.statusCode, 201);
      const body = response.json() as { orderId: string; attempt: string; startPayoutJobId: string };
      assert.equal(body.orderId, orderId);
      assert.equal(body.attempt, "1");
      // The quote was relayed as a real transaction, not skipped.
      assert.equal(sentTransactions.length, 1);

      const record = await readQuote(pool, orderId, 1n);
      assert.ok(record !== null);
      assert.equal(record.feeUsdc, quote.feeUsdc);

      const job = await readJob(pool, body.startPayoutJobId);
      assert.ok(job !== null);
      assert.equal(job.kind, JobKind.START_PAYOUT);
      assert.equal(job.orderId, orderId);
      assert.equal(job.attemptNumber, 1n);
    } finally {
      await app.close();
    }
  });

  it("rejects a quote whose signature does not recover to the claimed settler", async () => {
    const { orderId } = await createIntentWithOrder();
    const domain = { chainId: 296n, verifyingContract: VAULT };
    const { payout, sentTransactions } = fakePayout({ chainId: domain.chainId, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      // Signed correctly, then the settler field is swapped afterward, so
      // the signature no longer recovers to the claimed settler.
      const { quote, signature } = await signedQuoteFor(orderId, domain);
      const tamperedSettler = quote.settler === ASSET ? SETTLER : ASSET;

      const response = await app.inject({
        method: "POST",
        url: "/quotes/assign",
        headers: { authorization: `Bearer ${TOKEN}` },
        payload: {
          quote: {
            ...quote,
            settler: tamperedSettler,
            attempt: quote.attempt.toString(),
            principalUsdc: quote.principalUsdc.toString(),
            feeUsdc: quote.feeUsdc.toString(),
            amountInrPaise: quote.amountInrPaise.toString(),
            expiry: quote.expiry.toString(),
            nonce: quote.nonce.toString(),
          },
          signature,
        },
      });

      assert.equal(response.statusCode, 422);
      assert.equal(response.json().error, "UNAUTHORIZED_ATTESTATION");
      // Nothing was relayed or persisted off the back of a forged signature.
      assert.equal(sentTransactions.length, 0);
      assert.equal(await readQuote(pool, orderId, 1n), null);
    } finally {
      await app.close();
    }
  });
  it("refuses a payout webhook whose signature does not verify", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: "pb_x", status: "SUCCESS" } });
      const headers = signedWebhookHeaders(rawBody);
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers,
        // Same signature, one byte changed in the body.
        payload: rawBody.replace("SUCCESS", "SUCCESs"),
      });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error, "INVALID_SIGNATURE");
    } finally {
      await app.close();
    }
  });

  it("records a verified webhook once and queues an independent status read for its attempt", async () => {
    const { intentId, orderId } = await createAssignedOrder();
    const transferId = transferIdFor(orderId, 1n);
    const providerRefHash = providerRefHashFor("cashfree", transferId);
    await withTransaction(pool, (client) =>
      applyChainObservation(client, {
        chainId: 296n,
        txHash: hex32(),
        logIndex: 0,
        blockNumber: 3n,
        blockHash: hex32(),
        txIndex: 0,
        kind: "PaymentInitiated",
        orderId,
        intentId,
        ownerAddress: OWNER,
        vaultAddress: VAULT,
        state: OrderState.PAYING,
        attempt: 1n,
        settlerAddress: null,
        providerRefHash,
        providerStatus: ProviderStatus.INITIATED,
        terminalFailureVerified: false,
        setsAttempt: true,
        setsSettler: false,
        setsProviderRefHash: true,
        recordsAttempt: true,
      }),
    );

    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({
        type: "TRANSFER_SUCCESS",
        data: { transfer_id: transferId, cf_transfer_id: "cf-77", status: "SUCCESS" },
      });
      const first = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(first.statusCode, 200);
      assert.equal(first.json().reconcileQueued, true);

      // A redelivery of the same webhook changes nothing.
      const again = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(again.statusCode, 200);

      const events = await pool.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM provider_events WHERE provider_ref_hash = $1",
        [providerRefHash],
      );
      assert.equal(events.rows[0]?.total, "1");
      const jobs = await pool.query<{ total: string }>(
        "SELECT count(*)::text AS total FROM jobs WHERE order_id = $1 AND kind = 'RECONCILE_ATTEMPT'",
        [orderId],
      );
      assert.equal(jobs.rows[0]?.total, "1");

      // The webhook's claim alone moved nothing: the order is still PAYING
      // until RECONCILE_ATTEMPT reads the status from the provider itself.
      const order = await pool.query<{ state: string }>(
        "SELECT state FROM orders WHERE order_id = $1",
        [orderId],
      );
      assert.equal(order.rows[0]?.state, "PAYING");
    } finally {
      await app.close();
    }
  });

  it("accepts a verified webhook that arrives before its attempt is observed, without queuing", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT });
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: transferIdFor(hex32(), 1n), status: "PENDING" } });
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(response.statusCode, 200);
      assert.equal(response.json().reconcileQueued, false);
    } finally {
      await app.close();
    }
  });

  it("answers 503 to a payout webhook in simulator mode, which has no webhooks", async () => {
    const { payout } = fakePayout({ chainId: 296n, vaultAddress: VAULT }, null);
    const app = buildApp({ deps: { pool, config, payout } });
    try {
      const rawBody = JSON.stringify({ data: { transfer_id: "pb_x" } });
      const response = await app.inject({
        method: "POST",
        url: "/webhooks/payout",
        headers: signedWebhookHeaders(rawBody),
        payload: rawBody,
      });
      assert.equal(response.statusCode, 503);
    } finally {
      await app.close();
    }
  });
});
