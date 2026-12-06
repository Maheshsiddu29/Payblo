import type { Pool, PoolClient } from "pg";
import type { Log, PublicClient } from "viem";
import {
  type Address,
  type Bytes32,
  ProtocolCode,
  ProtocolError,
  amountFromDecimalString,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";
import { withTransaction } from "../db.ts";
import {
  type ChainObservation,
  applyChainObservation,
  recordUnresolvedObservation,
} from "../orders.ts";
import {
  type DecodedVaultEvent,
  INTENT_EVENTS_ABI,
  VAULT_EVENTS_ABI,
  decodeIntentConsumedLog,
  decodeVaultLog,
} from "./events.ts";
import { readOrder } from "./vault.ts";

/**
 * Largest block span read in one request.
 *
 * A relay will refuse or truncate an unbounded getLogs range, and a truncated
 * answer that looks successful would silently skip orders. Ranges are walked in
 * bounded steps instead.
 */
export const MAX_BLOCK_SPAN = 100n;

/** Where the observer has read to, for one vault on one chain. */
export type ChainCursor = {
  chainId: bigint;
  vaultAddress: Address;
  /** Highest block whose logs are fully applied. Inclusive. */
  lastScannedBlock: bigint;
};

/** What one observation pass did. */
export type ObserveResult = {
  fromBlock: bigint;
  toBlock: bigint;
  /** Logs that decoded to an order event. */
  decoded: number;
  /** Observations written. Lower than decoded when a log was already applied. */
  applied: number;
  /** Logs recorded to unresolved_observations because they could not link or verify. */
  unresolved: number;
};

/**
 * Reads the cursor for one vault, creating it at a starting block if absent.
 *
 * A freshly created cursor is stored one block before startBlock, not at
 * startBlock itself: last_scanned_block is inclusive of everything already
 * applied, and nothing has been applied yet, so the first scan must still
 * include startBlock rather than skip it.
 *
 * Inputs:
 *   client - Transaction client.
 *   chainId - Chain the vault is on.
 *   vaultAddress - Vault being observed.
 *   startBlock - Block to begin at when no cursor exists yet. The block the
 *   vault was deployed in; a lower value only wastes reads.
 *
 * Returns:
 *   The cursor, locked for update inside the caller's transaction.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the vault address is malformed.
 */
export async function readCursor(
  client: PoolClient,
  chainId: bigint,
  vaultAddress: Address,
  startBlock: bigint,
): Promise<ChainCursor> {
  const vault = parseAddress(vaultAddress);
  // A vault cannot be deployed in the genesis block, so startBlock is always
  // at least 1 in any real configuration; clamped at zero defensively rather
  // than underflowing the non-negative uint256 column.
  const initialLastScanned = startBlock > 0n ? startBlock - 1n : 0n;
  // Insert then select, both inside the caller's transaction, so two workers
  // cannot create two cursors for one vault.
  await client.query(
    `INSERT INTO chain_cursors (chain_id, vault_address, last_scanned_block)
     VALUES ($1, $2, $3)
     ON CONFLICT (chain_id, vault_address) DO NOTHING`,
    [chainId.toString(), vault, initialLastScanned.toString()],
  );
  const result = await client.query<{ last_scanned_block: string }>(
    `SELECT last_scanned_block FROM chain_cursors
     WHERE chain_id = $1 AND vault_address = $2
     FOR UPDATE`,
    [chainId.toString(), vault],
  );
  const row = result.rows[0];
  if (row === undefined) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Cursor vanished after insert");
  }
  return { chainId, vaultAddress: vault, lastScannedBlock: BigInt(row.last_scanned_block) };
}

/**
 * Reads the cursor for one vault without creating or locking it.
 *
 * For readiness reporting only: a probe must never create state, and must
 * never block behind an observation pass holding the row lock readCursor
 * takes.
 *
 * Inputs:
 *   pool - Database pool.
 *   chainId - Chain the vault is on.
 *   vaultAddress - Vault being observed.
 *
 * Returns:
 *   The last scanned block and when it was last advanced, or null when the
 *   vault has never been observed.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function peekCursor(
  pool: Pool,
  chainId: bigint,
  vaultAddress: Address,
): Promise<{ lastScannedBlock: bigint; updatedAt: Date } | null> {
  const result = await pool.query<{ last_scanned_block: string; updated_at: Date }>(
    `SELECT last_scanned_block, updated_at FROM chain_cursors WHERE chain_id = $1 AND vault_address = $2`,
    [chainId.toString(), parseAddress(vaultAddress)],
  );
  const row = result.rows[0];
  return row === undefined
    ? null
    : { lastScannedBlock: BigInt(row.last_scanned_block), updatedAt: row.updated_at };
}

/**
 * Moves a cursor forward, never backward.
 *
 * Inputs:
 *   client - Transaction client.
 *   cursor - Cursor being advanced.
 *   toBlock - Highest block now fully applied.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If toBlock is below the current position,
 *   which would re-open a range whose logs were already applied.
 */
export async function advanceCursor(
  client: PoolClient,
  cursor: ChainCursor,
  toBlock: bigint,
): Promise<void> {
  if (toBlock < cursor.lastScannedBlock) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "A cursor may not move backward",
    );
  }
  await client.query(
    `UPDATE chain_cursors
     SET last_scanned_block = $3, updated_at = now()
     WHERE chain_id = $1 AND vault_address = $2`,
    [cursor.chainId.toString(), cursor.vaultAddress, toBlock.toString()],
  );
}

/**
 * Checks an observed order against the intent it claims, before any row for
 * it is ever written.
 *
 * The chain already guarantees the intent id in IntentConsumed is the exact
 * one createAndLockOrder consumed in the same call that built this order, so
 * this is not re-deriving that link. It is checking that our own stored
 * intent still describes the same authorization the order actually locked:
 * owner, recipient commitment, debit ceiling, fee ceiling, minimum recipient
 * amount, and deadline. settlementAsset is not checked here because the
 * vault has exactly one settlement token for every order, already enforced
 * by AssetMismatch on chain; there is no order-specific value to compare it
 * against. riskPreference is not checked because the vault does not store
 * it on the order at all, so chain observation has nothing to compare.
 *
 * Inputs:
 *   client - Transaction client.
 *   chainClient - Chain client, used to read the authoritative Order.
 *   vaultAddress - Vault the order belongs to.
 *   intentId - Intent id read from IntentConsumed.
 *   orderId - Order id the intent was consumed into.
 *   ownerAddress - Owner read from the OrderCreated event.
 *
 * Returns:
 *   Null when the order matches the stored intent. Otherwise a short reason
 *   it does not, for unresolved_observations.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If a stored address or id is malformed.
 *   Error - If the chain read fails for a reason other than an unknown order.
 */
async function checkIntentAuthorization(
  client: PoolClient,
  chainClient: PublicClient,
  vaultAddress: Address,
  intentId: Bytes32,
  orderId: Bytes32,
  ownerAddress: Address,
): Promise<string | null> {
  const result = await client.query<{
    owner_address: string;
    recipient_commitment: string;
    max_debit_usdc: string;
    max_fee_usdc: string;
    min_inr_paise: string;
    deadline_seconds: string;
  }>(
    `SELECT owner_address, recipient_commitment,
            max_debit_usdc::text AS max_debit_usdc, max_fee_usdc::text AS max_fee_usdc,
            min_inr_paise::text AS min_inr_paise, deadline_seconds::text AS deadline_seconds
       FROM intents WHERE intent_id = $1`,
    [intentId],
  );
  const intentRow = result.rows[0];
  if (intentRow === undefined) {
    return "No stored intent for the intent id this order consumed";
  }
  if (parseAddress(intentRow.owner_address as Address) !== ownerAddress) {
    return "Order owner does not match the stored intent's owner";
  }

  const order = await readOrder(chainClient, vaultAddress, orderId);
  if (order.recipientCommitment !== parseBytes32(intentRow.recipient_commitment as Bytes32)) {
    return "Order recipient commitment does not match the stored intent";
  }
  if (order.maxDebitUsdc !== amountFromDecimalString(intentRow.max_debit_usdc)) {
    return "Order debit ceiling does not match the stored intent";
  }
  if (order.maxFeeUsdc !== amountFromDecimalString(intentRow.max_fee_usdc)) {
    return "Order fee ceiling does not match the stored intent";
  }
  if (order.minInrPaise !== amountFromDecimalString(intentRow.min_inr_paise)) {
    return "Order minimum recipient amount does not match the stored intent";
  }
  if (order.deadline !== amountFromDecimalString(intentRow.deadline_seconds)) {
    return "Order deadline does not match the stored intent";
  }
  return null;
}

/**
 * Builds an observation from a decoded event, given its intent and position.
 *
 * Inputs:
 *   event - Decoded vault event.
 *   intentId - Intent the order belongs to.
 *   ownerAddress - Order owner.
 *   chainId - Chain the log came from.
 *   vaultAddress - Vault that emitted it.
 *   log - The log the event decoded from, for its chain position.
 *
 * Returns:
 *   The observation, ready to apply.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the log is missing a block position
 *   field, which observeRange's own filtering should already have excluded.
 */
export function toObservation(
  event: DecodedVaultEvent,
  intentId: Bytes32,
  ownerAddress: Address,
  chainId: bigint,
  vaultAddress: Address,
  log: Log,
): ChainObservation {
  if (
    log.transactionHash === null ||
    log.logIndex === null ||
    log.blockNumber === null ||
    log.blockHash === null ||
    log.transactionIndex === null
  ) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Log is missing a block position field");
  }
  return {
    chainId,
    txHash: parseBytes32(log.transactionHash as Bytes32),
    logIndex: log.logIndex,
    blockNumber: log.blockNumber,
    blockHash: parseBytes32(log.blockHash as Bytes32),
    txIndex: log.transactionIndex,
    kind: event.name,
    orderId: event.orderId,
    intentId,
    ownerAddress,
    vaultAddress,
    state: event.state,
    attempt: event.attempt,
    settlerAddress: event.settlerAddress,
    providerRefHash: event.providerRefHash,
    providerStatus: event.providerStatus,
    terminalFailureVerified: event.terminalFailureVerified,
    setsAttempt: event.setsAttempt,
    setsSettler: event.setsSettler,
    setsProviderRefHash: event.setsProviderRefHash,
    recordsAttempt: event.recordsAttempt,
  };
}

/**
 * Keeps only logs this vault emitted, that are not part of a reorged-away
 * block, and that carry a complete block position.
 *
 * getLogs already filters by address server-side, and a bounded historical
 * range should never return a pending or removed log; this is defense
 * against a relay that does not honor that, not the primary mechanism.
 *
 * Inputs:
 *   logs - Logs as the chain client returned them.
 *   vaultAddress - Vault being observed.
 *
 * Returns:
 *   The logs worth decoding.
 *
 * Errors: None.
 */
function filterCanonicalLogs(logs: readonly Log[], vaultAddress: Address): Log[] {
  return logs.filter((log) => {
    if (log.removed) return false;
    if (parseAddress(log.address as Address) !== vaultAddress) return false;
    return (
      log.transactionHash !== null &&
      log.logIndex !== null &&
      log.blockNumber !== null &&
      log.blockHash !== null &&
      log.transactionIndex !== null
    );
  });
}

/**
 * Reads one bounded block range of vault logs and applies what it finds.
 *
 * The cursor is read and advanced in the same transaction that applies the
 * observations, so a failure anywhere leaves the cursor where it was and the
 * range is read again. Re-reading is safe because chain_receipts makes
 * application idempotent; advancing early would lose orders permanently, so
 * the cursor is never moved on a partial pass.
 *
 * An OrderCreated log is linked to its intent from this same range's
 * IntentConsumed logs, which the vault always emits in the same transaction;
 * there is no heuristic fallback. A log whose link cannot be found, or whose
 * on-chain order does not match the stored intent's authorization, is
 * recorded to unresolved_observations and left unapplied. The cursor still
 * advances past it: the log is in chain history and will not change, so
 * blocking on it would stop every later order too. A log that decodes to a
 * known event with the wrong field types is a hard failure of this whole
 * pass, since that means the ABI and the chain disagree, which is not safe
 * to paper over by skipping one log.
 *
 * Inputs:
 *   pool - Database pool.
 *   client - Chain client, already verified to serve the expected chain.
 *   chainId - Chain the vault is on. Compared against the client.
 *   vaultAddress - Vault to read.
 *   startBlock - Block to begin at when no cursor exists.
 *   headBlock - Highest block considered final enough to read.
 *
 * Returns:
 *   What the pass read and applied.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the client serves a different chain.
 *   DatabaseError - If the transaction could not be completed.
 *   Error - If the chain could not be read.
 */
export async function observeRange(
  pool: Pool,
  client: PublicClient,
  chainId: bigint,
  vaultAddress: Address,
  startBlock: bigint,
  headBlock: bigint,
): Promise<ObserveResult> {
  const actualChainId = BigInt(await client.getChainId());
  if (actualChainId !== chainId) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `Chain client serves ${actualChainId}, but ${chainId} was expected`,
    );
  }
  const vault = parseAddress(vaultAddress);

  return withTransaction(pool, async (tx) => {
    const cursor = await readCursor(tx, chainId, vault, startBlock);
    const fromBlock = cursor.lastScannedBlock + 1n;
    if (fromBlock > headBlock) {
      return { fromBlock, toBlock: cursor.lastScannedBlock, decoded: 0, applied: 0, unresolved: 0 };
    }

    const span = headBlock - fromBlock + 1n;
    const toBlock = span > MAX_BLOCK_SPAN ? fromBlock + MAX_BLOCK_SPAN - 1n : headBlock;

    const rawLogs = await client.getLogs({
      address: vault,
      events: [...VAULT_EVENTS_ABI, ...INTENT_EVENTS_ABI],
      fromBlock,
      toBlock,
    });
    const logs = filterCanonicalLogs(rawLogs, vault);

    // IntentConsumed and the OrderCreated it names are emitted by the same
    // call, so they are always in this same range; built first so the
    // lifecycle pass below never needs a heuristic fallback.
    const intentByOrderId = new Map<Bytes32, Bytes32>();
    for (const log of logs) {
      const consumed = decodeIntentConsumedLog(log);
      if (consumed !== null) {
        intentByOrderId.set(consumed.orderId, consumed.intentId);
      }
    }

    let decoded = 0;
    let applied = 0;
    let unresolved = 0;

    for (const log of logs) {
      const event = decodeVaultLog(log);
      if (event === null) continue;
      decoded += 1;

      const link = await resolveOrderLink(tx, client, vault, event, intentByOrderId);
      if (!link.ok) {
        unresolved += 1;
        await recordUnresolvedObservation(tx, {
          chainId,
          txHash: parseBytes32(log.transactionHash as Bytes32),
          logIndex: log.logIndex as number,
          kind: event.name,
          orderId: event.orderId,
          reason: link.reason,
        });
        continue;
      }

      const observation = toObservation(event, link.intentId, link.ownerAddress, chainId, vault, log);
      const result = await applyChainObservation(tx, observation);
      if (result.applied) applied += 1;
    }

    await advanceCursor(tx, cursor, toBlock);
    return { fromBlock, toBlock, decoded, applied, unresolved };
  });
}

/**
 * Finds the intent and owner for a decoded event.
 *
 * An OrderCreated is matched to the intent id its own transaction's
 * IntentConsumed log named, then checked against the stored intent's
 * authorization. Every later event names only the order, so its intent and
 * owner are read from the order row that OrderCreated already wrote. An
 * event that arrives before its OrderCreated therefore has nowhere to
 * attach, which is why it is reported rather than applied against invented
 * details.
 *
 * Inputs:
 *   client - Transaction client.
 *   chainClient - Chain client, used to verify a fresh OrderCreated.
 *   vaultAddress - Vault being observed.
 *   event - Decoded vault event.
 *   intentByOrderId - Intent ids this range's IntentConsumed logs named, by order id.
 *
 * Returns:
 *   The intent id and owner when the order can be identified and verified,
 *   or a reason it cannot.
 *
 * Errors:
 *   ProtocolError - If a stored address or id is malformed.
 */
async function resolveOrderLink(
  client: PoolClient,
  chainClient: PublicClient,
  vaultAddress: Address,
  event: DecodedVaultEvent,
  intentByOrderId: ReadonlyMap<Bytes32, Bytes32>,
): Promise<{ ok: true; intentId: Bytes32; ownerAddress: Address } | { ok: false; reason: string }> {
  const existing = await client.query<{ intent_id: string; owner_address: string }>(
    "SELECT intent_id, owner_address FROM orders WHERE order_id = $1",
    [event.orderId],
  );
  const row = existing.rows[0];
  if (row !== undefined) {
    return {
      ok: true,
      intentId: row.intent_id as Bytes32,
      ownerAddress: parseAddress(row.owner_address as Address),
    };
  }

  if (event.ownerAddress === null) {
    return { ok: false, reason: "Event names no order and no order row exists yet" };
  }

  const intentId = intentByOrderId.get(event.orderId);
  if (intentId === undefined) {
    return { ok: false, reason: "No IntentConsumed log in this range named this order" };
  }

  const mismatch = await checkIntentAuthorization(
    client,
    chainClient,
    vaultAddress,
    intentId,
    event.orderId,
    event.ownerAddress,
  );
  if (mismatch !== null) {
    return { ok: false, reason: mismatch };
  }

  return { ok: true, intentId, ownerAddress: event.ownerAddress };
}
