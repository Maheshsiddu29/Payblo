import type { Pool } from "pg";
import type { PublicClient } from "viem";
import type { ChainConfig } from "./config.ts";
import { observeRange } from "./chain/observer.ts";
import { type Job, JobKind, enqueueJob } from "./jobs.ts";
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

/**
 * Assembles the handlers this process can actually run.
 *
 * A kind is registered only when its dependencies exist. An unregistered kind
 * makes the worker record the job as failed with that reason, which is the
 * honest outcome: pretending a job succeeded because nothing could run it would
 * mark a payout done that never happened.
 *
 * START_PAYOUT and RECONCILE_ATTEMPT stay unregistered until EX04 supplies a
 * payment provider. PUBLISH_RECEIPT stays unregistered until a Hedera topic and
 * a funded account exist to submit to.
 *
 * Inputs:
 *   chain - Chain dependencies, or null when no vault is configured.
 *
 * Returns:
 *   Handler per job kind, possibly empty.
 *
 * Errors:
 *   None.
 */
export function buildHandlers(chain: ChainDeps | null): Readonly<Record<string, JobHandler>> {
  const handlers: Record<string, JobHandler> = {};
  if (chain !== null) {
    handlers.OBSERVE_ORDER = makeObserveOrderHandler(chain);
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
