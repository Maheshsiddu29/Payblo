import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import type { Pool } from "pg";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { type Address, type Bytes32, OrderState, ProviderStatus } from "@payblo/shared";
import { type PersistenceConfig, loadPersistenceConfig } from "../src/config.ts";
import { createPool, runMigrations, withTransaction } from "../src/db.ts";
import { type IntentRequest, createIntent } from "../src/intents.ts";
import { JobKind, JobState, enqueueJob, readJob } from "../src/jobs.ts";
import { applyChainObservation } from "../src/orders.ts";
import { recordQuote } from "../src/quotes.ts";
import { type PayoutDeps, buildHandlers } from "../src/handlers.ts";
import { runOnce } from "../src/worker.ts";
import type { CashfreeClient, TransferStatus } from "../src/providers/cashfree.ts";

/**
 * These tests need a real PostgreSQL, the same requirement persistence.test.ts
 * has: they verify what the START_PAYOUT and RECONCILE_ATTEMPT handlers
 * actually write, not only what they return. Set TEST_DATABASE_URL to a
 * scratch database; the suite creates its own schema and drops it after.
 */
const TEST_DATABASE_URL = (process.env.TEST_DATABASE_URL ?? "").trim();
const skip =
  TEST_DATABASE_URL.length === 0
    ? "TEST_DATABASE_URL is not set, so the payout handler suite cannot run"
    : false;

const KEY_HEX = "11".repeat(32);
const TOKEN = "a".repeat(32);
const OWNER = "0x1111111111111111111111111111111111111111" as Address;
const ASSET = "0x2222222222222222222222222222222222222222" as Address;
const SETTLER = "0x3333333333333333333333333333333333333333" as Address;
const VAULT = "0x4444444444444444444444444444444444444444" as Address;
const ATTESTOR_KEY = `0x${"bb".repeat(32)}` as `0x${string}`;
const ATTESTOR_ADDRESS = privateKeyToAddress(ATTESTOR_KEY) as Address;

let pool: Pool;
let schema: string;
let config: PersistenceConfig;

/** A fresh 32-byte hex value. */
function hex32(): Bytes32 {
  return `0x${randomBytes(32).toString("hex")}`;
}

/** Current unix seconds. */
function nowSeconds(): bigint {
  return BigInt(Math.floor(Date.now() / 1000));
}

/** A valid intent request, with a real UPI-shaped recipient to seal and later open. */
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

/** Creates an intent and the LOCKED order that belongs to it. */
async function createIntentWithOrder(): Promise<{ intentId: Bytes32; orderId: Bytes32 }> {
  const caller = { ownerId: "demo", ownerAddress: OWNER };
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
 * Creates an order, advances it to ASSIGNED with attempt 1 and SETTLER
 * bound, and records a quote for that attempt, exactly what START_PAYOUT
 * needs to find before it will call Cashfree.
 *
 * Inputs:
 *   amountInrPaise - Amount the recorded quote carries.
 *
 * Returns:
 *   The order id and intent id, ready for START_PAYOUT.
 *
 * Errors: None.
 */
async function createAssignedOrderWithQuote(
  amountInrPaise = 8_000_000n,
): Promise<{ orderId: Bytes32; intentId: Bytes32 }> {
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
  await recordQuote(
    pool,
    { chainId: 296n, verifyingContract: VAULT },
    {
      orderId,
      attempt: 1n,
      settler: SETTLER,
      recipientCommitment: hex32(),
      settlementAsset: ASSET,
      principalUsdc: 1_000_000n,
      feeUsdc: 10_000n,
      amountInrPaise,
      expiry: nowSeconds() + 3600n,
      nonce: BigInt(Math.floor(Math.random() * 1_000_000_000)),
    },
    `0x${"cd".repeat(65)}`,
  );
  return { orderId, intentId };
}

/** Advances an order already at ASSIGNED/attempt 1 to PAYING, as PaymentInitiated would. */
async function markPaying(orderId: Bytes32, intentId: Bytes32): Promise<void> {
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
      providerRefHash: hex32(),
      providerStatus: ProviderStatus.INITIATED,
      terminalFailureVerified: false,
      setsAttempt: true,
      setsSettler: false,
      setsProviderRefHash: true,
      recordsAttempt: true,
    }),
  );
}

/**
 * Builds a fake wallet client that records every call and always reports a
 * successful receipt, and a matching PayoutDeps around a given CashfreeClient.
 *
 * Inputs:
 *   cashfreeClient - Fake Cashfree the handler under test should call.
 *
 * Returns:
 *   payout - Dependencies for makeStartPayoutHandler / makeReconcileAttemptHandler.
 *   sent - Every call sendTransaction was made with.
 *
 * Errors: None.
 */
function fakePayoutDeps(cashfreeClient: CashfreeClient): { payout: PayoutDeps; sent: unknown[] } {
  const sent: unknown[] = [];
  const walletClient = {
    sendTransaction: async (args: unknown) => {
      sent.push(args);
      return hex32();
    },
  } as unknown as WalletClient<Transport, Chain | undefined, Account>;
  const publicClient = {
    waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 9n }),
  } as unknown as PublicClient;
  return {
    payout: {
      walletClient,
      publicClient,
      attestorPrivateKey: ATTESTOR_KEY,
      attestorAddress: ATTESTOR_ADDRESS,
      cashfreeClient,
      chainId: 296n,
      vaultAddress: VAULT,
    },
    sent,
  };
}

/** A CashfreeClient stub whose two methods return whatever this test supplies. */
function stubCashfree(
  initiateTransfer: CashfreeClient["initiateTransfer"],
  getTransferStatus: CashfreeClient["getTransferStatus"],
): CashfreeClient {
  return { initiateTransfer, getTransferStatus };
}

describe("payout handlers", { skip }, () => {
  before(async () => {
    schema = `payblo_test_${randomBytes(6).toString("hex")}`;
    const bootstrap = createPool(TEST_DATABASE_URL, 2);
    await bootstrap.query(`CREATE SCHEMA ${schema}`);
    await bootstrap.end();

    pool = createPool(TEST_DATABASE_URL, 10, schema);
    await runMigrations(pool);
    config = loadPersistenceConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      RECIPIENT_ENCRYPTION_KEY: KEY_HEX,
      API_TOKENS: `${TOKEN}:demo:${OWNER}`,
    });
  });

  after(async () => {
    await pool.end();
    const teardown = createPool(TEST_DATABASE_URL, 2);
    await teardown.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await teardown.end();
  });

  // runOnce's claimJob takes the single oldest PENDING job across the whole
  // table, not the one a given test just enqueued. Without this, a job left
  // behind by an earlier test (e.g. the RECONCILE_ATTEMPT a successful
  // START_PAYOUT enqueues, which nothing here ever runs) would be claimed
  // ahead of the job under test.
  beforeEach(async () => {
    await pool.query("DELETE FROM jobs");
  });

  describe("START_PAYOUT", () => {
    it("calls Cashfree, relays markPaymentInitiated and enqueues RECONCILE_ATTEMPT", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      let initiateCalls = 0;
      const cashfree = stubCashfree(
        async (request) => {
          initiateCalls += 1;
          assert.equal(request.recipientVpa, "payee@upi");
          assert.equal(request.amountInrPaise, 8_000_000n);
          return { providerEventId: "cf-success-1" };
        },
        async () => {
          throw new Error("getTransferStatus should not be called by START_PAYOUT");
        },
      );
      const { payout, sent } = fakePayoutDeps(cashfree);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(initiateCalls, 1);
      assert.equal(sent.length, 1);

      const job = await readJob(pool, jobId);
      assert.equal(job?.state, JobState.DONE);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider = 'cashfree'",
      );
      assert.equal(events.rows.length, 1);
      assert.equal(events.rows[0]?.provider_status, "INITIATED");

      const reconcileJobs = await pool.query<{ kind: string }>(
        "SELECT kind FROM jobs WHERE order_id = $1 AND kind = 'RECONCILE_ATTEMPT'",
        [orderId],
      );
      assert.equal(reconcileJobs.rows.length, 1);
    });

    it("does not call Cashfree again when the order already left ASSIGNED", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      let initiateCalls = 0;
      const cashfree = stubCashfree(
        async () => {
          initiateCalls += 1;
          return { providerEventId: "cf-should-not-run" };
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree);
      await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:retry`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(initiateCalls, 0);
    });

    it("retries rather than quarantines when the quote is missing, since no effect began", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      // Remove the quote recordQuote stored in the fixture above, so the
      // handler finds the order ASSIGNED but has nothing to read the
      // payout's amount from.
      await pool.query("DELETE FROM quotes WHERE order_id = $1", [orderId]);

      const cashfree = stubCashfree(
        async () => {
          throw new Error("must not be called without a quote");
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:no-quote`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "failed");
      assert.match(tick.reason, /quote/);
      const job = await readJob(pool, jobId);
      // The handler threw before beginEffect, so this is a plain retry, not
      // a quarantine: nothing irreversible could have happened yet.
      assert.equal(job?.state, JobState.PENDING);
    });

    it("quarantines rather than retries when Cashfree fails after the effect was marked started", async () => {
      const { orderId } = await createAssignedOrderWithQuote();
      const cashfree = stubCashfree(
        async () => {
          throw new Error("Cashfree sandbox unreachable");
        },
        async () => {
          throw new Error("not used");
        },
      );
      const { payout } = fakePayoutDeps(cashfree);
      const { jobId } = await enqueueJob(pool, {
        kind: JobKind.START_PAYOUT,
        dedupeKey: `start-payout:${orderId}:1:crash`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "failed");
      const job = await readJob(pool, jobId);
      // beginEffect already recorded the attempt as started before
      // initiateTransfer threw, so the worker must quarantine this rather
      // than hand it to another run: a blind retry could pay twice.
      assert.equal(job?.state, JobState.NEEDS_RECONCILIATION);
    });
  });

  describe("RECONCILE_ATTEMPT", () => {
    it("records a PENDING read and completes without relaying anything", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.PENDING,
          providerEventId: "cf-pending-1",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(sent.length, 0);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-pending-1'",
      );
      assert.equal(events.rows[0]?.provider_status, "PENDING");
    });

    it("relays markReconciling and releaseAfterSuccess once Cashfree reports SUCCESS", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.SUCCESS,
          providerEventId: "cf-success-2",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      // One relay for markReconciling (order was PAYING, not yet
      // RECONCILING in this projection) and one for releaseAfterSuccess.
      assert.equal(sent.length, 2);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-success-2'",
      );
      assert.equal(events.rows[0]?.provider_status, "SUCCESS");
    });

    it("relays recordTerminalFailure once Cashfree reports a final failure", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.FINAL_FAILURE,
          providerEventId: "cf-failed-1",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      assert.equal(sent.length, 2);

      const events = await pool.query<{ provider_status: string }>(
        "SELECT provider_status FROM provider_events WHERE provider_event_id = 'cf-failed-1'",
      );
      assert.equal(events.rows[0]?.provider_status, "FINAL_FAILURE");
    });

    it("does not relay markReconciling twice once the order already shows RECONCILING", async () => {
      const { orderId, intentId } = await createAssignedOrderWithQuote();
      await markPaying(orderId, intentId);
      await withTransaction(pool, (client) =>
        applyChainObservation(client, {
          chainId: 296n,
          txHash: hex32(),
          logIndex: 0,
          blockNumber: 4n,
          blockHash: hex32(),
          txIndex: 0,
          kind: "ReconciliationStarted",
          orderId,
          intentId,
          ownerAddress: OWNER,
          vaultAddress: VAULT,
          state: OrderState.RECONCILING,
          attempt: 1n,
          settlerAddress: null,
          providerRefHash: null,
          providerStatus: ProviderStatus.UNKNOWN,
          terminalFailureVerified: false,
          setsAttempt: false,
          setsSettler: false,
          setsProviderRefHash: false,
          recordsAttempt: false,
        }),
      );
      const cashfree = stubCashfree(
        async () => {
          throw new Error("not used");
        },
        async (): Promise<TransferStatus> => ({
          status: ProviderStatus.SUCCESS,
          providerEventId: "cf-success-3",
        }),
      );
      const { payout, sent } = fakePayoutDeps(cashfree);
      await enqueueJob(pool, {
        kind: JobKind.RECONCILE_ATTEMPT,
        dedupeKey: `reconcile:${orderId}:1`,
        orderId,
        attemptNumber: 1n,
      });

      const tick = await runOnce({ pool, config, handlers: buildHandlers(null, payout) });
      assert.equal(tick.outcome, "completed");
      // Only the attestation relay: markReconciling was skipped because the
      // projection already shows RECONCILING.
      assert.equal(sent.length, 1);
    });
  });
});
