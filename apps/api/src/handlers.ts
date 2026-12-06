import type { Pool } from "pg";
import { keccak256, toBytes } from "viem";
import type { Account, Chain, PublicClient, Transport, WalletClient } from "viem";
import {
  AttestationStatus,
  OrderState,
  ProviderStatus,
  type Address,
  type Bytes32,
  type Eip712Domain,
  type PayoutAttestation,
  parseBytes32,
} from "@payblo/shared";
import { signAttestation } from "./attestor.ts";
import { observeRange } from "./chain/observer.ts";
import { sendVaultCall } from "./chain/relay.ts";
import {
  buildMarkPaymentInitiatedCall,
  buildMarkReconcilingCall,
  buildReleaseAfterSuccessCall,
  buildRecordTerminalFailureCall,
} from "./chain/vault.ts";
import type { ChainConfig } from "./config.ts";
import { openRecipient } from "./intents.ts";
import { type Job, JobKind, enqueueJob } from "./jobs.ts";
import {
  listOrderAttemptsByState,
  readOrderForPayout,
  recordProviderEvent,
} from "./orders.ts";
import type { CashfreeClient } from "./providers/cashfree.ts";
import { readQuote } from "./quotes.ts";
import type { HandlerContext, JobHandler } from "./worker.ts";

/** What the observe handler needs beyond the worker's own context. */
export type ChainDeps = {
  client: PublicClient;
  config: ChainConfig;
};

/**
 * Builds the handler that reads vault logs into the orders projection.
 *
 * The handler deliberately does not call beginEffect. beginEffect exists to
 * quarantine a job whose external effect may already have happened, and that is
 * the right behaviour for a payout or a transaction. Observing is a read: it
 * sends nothing, changes nothing off our own database, and its writes are
 * idempotent through chain_receipts. Marking it as an effect would quarantine a
 * job that is safe to retry and stop the projection advancing.
 *
 * Inputs:
 *   deps.client - Chain client, verified to serve the configured chain.
 *   deps.config - Which vault to read and where to start.
 *
 * Returns:
 *   A handler for the OBSERVE_ORDER kind.
 *
 * Errors:
 *   None.
 */
export function makeObserveOrderHandler(deps: ChainDeps): JobHandler {
  /**
   * Reads one bounded range of vault logs and applies what it finds.
   *
   * Inputs:
   *   _job - The claimed job. Its payload is not used: the range to read comes
   *   from the stored cursor, not from the job, so a stale or repeated job
   *   cannot make the observer re-read or skip a range.
   *   context - Worker context, for the pool.
   *
   * Returns: nothing.
   *
   * Errors:
   *   ProtocolError INVALID_POLICY - If the client serves another chain.
   *   DatabaseError - If the transaction could not be completed.
   *   Error - If the chain could not be read.
   */
  return async function observeOrder(_job: Job, context: HandlerContext): Promise<void> {
    const head = await deps.client.getBlockNumber();
    // Stay behind the head by the configured margin. On a chain that can
    // reorganize, reading the tip would record state that is later undone, and
    // the cursor would already have moved past it.
    const safeHead = head > deps.config.confirmations ? head - deps.config.confirmations : 0n;
    if (safeHead === 0n) return;

    await observeRange(
      context.pool,
      deps.client,
      deps.config.chainId,
      deps.config.vaultAddress,
      deps.config.startBlock,
      safeHead,
    );
  };
}

/** What the EX04 payout handlers need beyond the worker's own context. */
export type PayoutDeps = {
  /** Bound to the coordinator account. Sends every vault write this file relays: markPaymentInitiated, markReconciling, releaseAfterSuccess, recordTerminalFailure. */
  walletClient: WalletClient<Transport, Chain | undefined, Account>;
  /** Same chain as walletClient, to wait for each call's receipt. */
  publicClient: PublicClient;
  /** Signs PayoutAttestation only. Never sends a transaction itself. */
  attestorPrivateKey: `0x${string}`;
  /** Derived once from attestorPrivateKey, for the expectedAttestor checks vault.ts's build*Call functions already do. */
  attestorAddress: Address;
  cashfreeClient: CashfreeClient;
  chainId: bigint;
  vaultAddress: Address;
};

/**
 * keccak256 of a payout provider's own event or transfer id, as the
 * providerRefHash that binds an attempt to it on chain.
 *
 * Never hash a recipient identifier with this: providerRefHash is public
 * (it is an event argument and a column), and a UPI id must never be
 * derivable from anything the chain or the database holds.
 *
 * Inputs:
 *   value - Provider-supplied id, e.g. Cashfree's cf_transfer_id.
 *
 * Returns:
 *   The 32-byte digest.
 *
 * Errors: None.
 */
function hashProviderEventId(value: string): Bytes32 {
  return parseBytes32(keccak256(toBytes(value)) as Bytes32);
}

/**
 * Builds the handler that starts one attempt's payout with Cashfree.
 *
 * beginEffect is called only once the order, its quote and the recipient
 * are all known good, and right before initiateTransfer: that call is the
 * one thing here that cannot be safely repeated. The on-chain relay after
 * it is not re-guarded the same way, because a retried markPaymentInitiated
 * for an order no longer in ASSIGNED simply reverts; Cashfree has no such
 * guard from this side.
 *
 * Inputs:
 *   deps - Coordinator account, chain and Cashfree settings.
 *
 * Returns:
 *   A handler for the START_PAYOUT kind.
 *
 * Errors:
 *   None. Failures are the handler's own thrown errors, recorded by the
 *   worker per its own contract.
 */
export function makeStartPayoutHandler(deps: PayoutDeps): JobHandler {
  /**
   * Inputs:
   *   job - The claimed job. Its orderId and attemptNumber were set when
   *   POST /quotes/assign enqueued it.
   *   context - Worker context, for the pool, the recipient key and
   *   beginEffect.
   *
   * Returns: nothing.
   *
   * Errors:
   *   Error - If the job was enqueued without an order and attempt, names
   *   an order that does not exist, or has no recorded quote.
   *   ProtocolError INVALID_POLICY - If markPaymentInitiated reverted.
   */
  return async function startPayout(job: Job, context: HandlerContext): Promise<void> {
    if (job.orderId === null || job.attemptNumber === null) {
      throw new Error(`START_PAYOUT job ${job.jobId} was enqueued without an order and attempt`);
    }
    const order = await readOrderForPayout(context.pool, job.orderId);
    if (order === null) {
      throw new Error(`START_PAYOUT job ${job.jobId} names an order that does not exist`);
    }
    if (order.state !== OrderState.ASSIGNED || order.settlerAddress === null) {
      // Already moved on by an earlier, successful run of this same job
      // (effect started, but completion was lost before the worker could
      // record it), or the order left ASSIGNED some other way. Either way,
      // calling Cashfree again from here could pay twice.
      return;
    }
    const quote = await readQuote(context.pool, job.orderId, job.attemptNumber);
    if (quote === null) {
      throw new Error(
        `START_PAYOUT job ${job.jobId} has no recorded quote for attempt ${job.attemptNumber.toString()}`,
      );
    }

    const recipientVpa = openRecipient(context.config.recipientKey, order.sealedRecipient);

    const started = await context.beginEffect();
    if (!started) return;

    const transferId = `${order.orderId}:${job.attemptNumber.toString()}`;
    const { providerEventId } = await deps.cashfreeClient.initiateTransfer({
      transferId,
      amountInrPaise: quote.amountInrPaise,
      recipientVpa,
    });
    const providerRefHash = hashProviderEventId(providerEventId);

    await sendVaultCall(
      deps.walletClient,
      deps.publicClient,
      buildMarkPaymentInitiatedCall(deps.vaultAddress, order.orderId, job.attemptNumber, providerRefHash),
    );

    await recordProviderEvent(context.pool, {
      provider: "cashfree",
      providerEventId,
      providerRefHash,
      providerStatus: ProviderStatus.INITIATED,
      payloadDigest: hashProviderEventId(`${providerEventId}:INITIATED`),
    });

    await enqueueJob(context.pool, {
      kind: JobKind.RECONCILE_ATTEMPT,
      dedupeKey: `reconcile:${order.orderId}:${job.attemptNumber.toString()}`,
      orderId: order.orderId,
      attemptNumber: job.attemptNumber,
    });
  };
}

/**
 * Builds the handler that checks one attempt's Cashfree status and, once
 * resolved, self-attests and relays the result.
 *
 * Runs once per claim and always completes: "still pending" is not a
 * failure, so it is never thrown (per worker.ts's own contract, a thrown
 * error is a failure the worker decides the retry for, which is the wrong
 * outcome for an attempt that simply has not resolved yet). The next tick's
 * job checks again. beginEffect is called only once the result resolves,
 * right before signing and relaying the attestation: that is the one
 * irreversible step here, since a released or recorded order cannot be
 * attested again.
 *
 * Inputs:
 *   deps - Coordinator and attestor keys, chain and Cashfree settings.
 *
 * Returns:
 *   A handler for the RECONCILE_ATTEMPT kind.
 *
 * Errors:
 *   None. Failures are the handler's own thrown errors.
 */
export function makeReconcileAttemptHandler(deps: PayoutDeps): JobHandler {
  /**
   * Inputs:
   *   job - The claimed job, carrying the order and attempt to check.
   *   context - Worker context.
   *
   * Returns: nothing.
   *
   * Errors:
   *   Error - If the job was enqueued without an order and attempt, names
   *   an order that does not exist, or is missing the quote or settler its
   *   attempt needs.
   *   ProtocolError - If relaying markReconciling, releaseAfterSuccess or
   *   recordTerminalFailure reverted, or the attestation signature did not
   *   recover to the configured attestor.
   */
  return async function reconcileAttempt(job: Job, context: HandlerContext): Promise<void> {
    if (job.orderId === null || job.attemptNumber === null) {
      throw new Error(
        `RECONCILE_ATTEMPT job ${job.jobId} was enqueued without an order and attempt`,
      );
    }
    const order = await readOrderForPayout(context.pool, job.orderId);
    if (order === null) {
      throw new Error(`RECONCILE_ATTEMPT job ${job.jobId} names an order that does not exist`);
    }
    if (order.state !== OrderState.PAYING && order.state !== OrderState.RECONCILING) {
      // Resolved by an earlier run, or moved on some other way (reopened,
      // cancelled). Checking Cashfree again has no order left to act on.
      return;
    }
    const quote = await readQuote(context.pool, job.orderId, job.attemptNumber);
    if (quote === null || order.settlerAddress === null) {
      throw new Error(
        `RECONCILE_ATTEMPT job ${job.jobId} is missing the quote or settler its attempt needs`,
      );
    }

    const transferId = `${order.orderId}:${job.attemptNumber.toString()}`;
    const status = await deps.cashfreeClient.getTransferStatus(transferId);

    if (status.status === ProviderStatus.PENDING) {
      await recordProviderEvent(context.pool, {
        provider: "cashfree",
        providerEventId: status.providerEventId,
        providerRefHash: hashProviderEventId(status.providerEventId),
        providerStatus: ProviderStatus.PENDING,
        payloadDigest: hashProviderEventId(`${status.providerEventId}:PENDING`),
      });
      return;
    }

    const started = await context.beginEffect();
    if (!started) return;

    const domain: Eip712Domain = { chainId: deps.chainId, verifyingContract: deps.vaultAddress };

    if (order.state !== OrderState.RECONCILING) {
      // The observer has not yet applied this order's ReconciliationStarted
      // from a prior run. If a concurrent run already relayed this and the
      // chain has moved past PAYING, this call simply reverts (no second
      // effect happens); the next tick, by when the observer should have
      // caught up, skips straight to the attestation below.
      await sendVaultCall(
        deps.walletClient,
        deps.publicClient,
        buildMarkReconcilingCall(deps.vaultAddress, order.orderId),
      );
    }

    const attestationStatus =
      status.status === ProviderStatus.SUCCESS
        ? AttestationStatus.SUCCESS
        : AttestationStatus.FINAL_FAILURE;
    const providerRefHash = hashProviderEventId(status.providerEventId);
    const attestation: PayoutAttestation = {
      orderId: order.orderId,
      attempt: job.attemptNumber,
      settler: order.settlerAddress,
      recipientCommitment: order.recipientCommitment,
      settlementAsset: order.settlementAsset,
      principalUsdc: quote.principalUsdc,
      feeUsdc: quote.feeUsdc,
      amountInrPaise: quote.amountInrPaise,
      providerRefHash,
      status: attestationStatus,
      timestamp: BigInt(Math.floor(Date.now() / 1000)),
    };
    const signature = await signAttestation(deps.attestorPrivateKey, domain, attestation);
    const call =
      attestationStatus === AttestationStatus.SUCCESS
        ? await buildReleaseAfterSuccessCall(domain, attestation, signature, deps.attestorAddress)
        : await buildRecordTerminalFailureCall(domain, attestation, signature, deps.attestorAddress);
    await sendVaultCall(deps.walletClient, deps.publicClient, call);

    await recordProviderEvent(context.pool, {
      provider: "cashfree",
      providerEventId: status.providerEventId,
      providerRefHash,
      providerStatus:
        attestationStatus === AttestationStatus.SUCCESS
          ? ProviderStatus.SUCCESS
          : ProviderStatus.FINAL_FAILURE,
      payloadDigest: hashProviderEventId(`${status.providerEventId}:${attestationStatus}`),
    });
  };
}

/**
 * Assembles the handlers this process can actually run.
 *
 * A kind is registered only when its dependencies exist. An unregistered kind
 * makes the worker record the job as failed with that reason, which is the
 * honest outcome: pretending a job succeeded because nothing could run it would
 * mark a payout done that never happened.
 *
 * PUBLISH_RECEIPT stays unregistered until a Hedera topic and a funded
 * account exist to submit to.
 *
 * Inputs:
 *   chain - Chain dependencies, or null when no vault is configured.
 *   payout - Payout dependencies, or null when EX04 is not configured.
 *
 * Returns:
 *   Handler per job kind, possibly empty.
 *
 * Errors:
 *   None.
 */
export function buildHandlers(
  chain: ChainDeps | null,
  payout: PayoutDeps | null = null,
): Readonly<Record<string, JobHandler>> {
  const handlers: Record<string, JobHandler> = {};
  if (chain !== null) {
    handlers.OBSERVE_ORDER = makeObserveOrderHandler(chain);
  }
  if (payout !== null) {
    handlers.START_PAYOUT = makeStartPayoutHandler(payout);
    handlers.RECONCILE_ATTEMPT = makeReconcileAttemptHandler(payout);
  }
  return handlers;
}

/**
 * How often an observation job is queued, in milliseconds.
 *
 * Observation is polling, not a reaction to one order: an order appears in the
 * vault's logs some time after the intent was created, and later events arrive
 * later still. So nothing per-order can trigger it and a scheduler has to.
 */
export const OBSERVE_INTERVAL_MS = 5_000;

/**
 * Queues one observation job for the current interval, if none is queued yet.
 *
 * The dedupe key carries the interval the job belongs to, so the queue's own
 * unique constraint collapses repeats: two processes ticking at once, or one
 * ticking twice, produce a single job. That keeps the schedule in the database
 * rather than in a timer, so a restart does not lose or double it.
 *
 * Inputs:
 *   pool - Database pool.
 *   chain - Which vault is being observed.
 *   nowMs - Current unix milliseconds.
 *
 * Returns:
 *   created - False when this interval's job was already queued.
 *
 * Errors:
 *   None specific. A driver failure propagates unchanged.
 */
export async function enqueueObservation(
  pool: Pool,
  chain: ChainConfig,
  nowMs: number,
): Promise<{ jobId: string; created: boolean }> {
  const bucket = Math.floor(nowMs / OBSERVE_INTERVAL_MS);
  return enqueueJob(pool, {
    kind: JobKind.OBSERVE_ORDER,
    dedupeKey: `observe:${chain.chainId}:${chain.vaultAddress}:${bucket}`,
    // Reading a range is safe to retry, so a transient relay failure should not
    // burn through an attempt budget sized for a payout.
    maxAttempts: 3,
  });
}

/**
 * How often a reconciliation job is queued for every order still PAYING or
 * RECONCILING, in milliseconds.
 *
 * Checking Cashfree's status is polling for the same reason observation is:
 * nothing pushes a status change here, so a scheduler has to ask.
 */
export const RECONCILE_INTERVAL_MS = 10_000;

/**
 * Queues one reconciliation job for every order currently PAYING or
 * RECONCILING, for the current interval, if none is queued yet.
 *
 * PAYING is included, not only RECONCILING: a fresh order may not show as
 * RECONCILING in this projection yet if the observer has not applied its
 * ReconciliationStarted, and this tick is what notices it needs checking at
 * all, the same reason enqueueObservation does this for OBSERVE_ORDER.
 *
 * Inputs:
 *   pool - Database pool.
 *   nowMs - Current unix milliseconds.
 *
 * Returns:
 *   enqueued - How many jobs this call actually created.
 *
 * Errors:
 *   None specific. A driver failure propagates unchanged.
 */
export async function enqueueReconciliationTick(
  pool: Pool,
  nowMs: number,
): Promise<{ enqueued: number }> {
  const bucket = Math.floor(nowMs / RECONCILE_INTERVAL_MS);
  const [paying, reconciling] = await Promise.all([
    listOrderAttemptsByState(pool, OrderState.PAYING),
    listOrderAttemptsByState(pool, OrderState.RECONCILING),
  ]);
  let enqueued = 0;
  for (const { orderId, attempt } of [...paying, ...reconciling]) {
    const { created } = await enqueueJob(pool, {
      kind: JobKind.RECONCILE_ATTEMPT,
      dedupeKey: `reconcile-tick:${orderId}:${attempt.toString()}:${bucket}`,
      orderId,
      attemptNumber: attempt,
      maxAttempts: 3,
    });
    if (created) enqueued += 1;
  }
  return { enqueued };
}
