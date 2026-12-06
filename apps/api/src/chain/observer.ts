import type { Pool, PoolClient } from "pg";
import type { PublicClient } from "viem";
import {
  type Address,
  type Bytes32,
  ProtocolCode,
  ProtocolError,
  parseAddress,
} from "@payblo/shared";
import { withTransaction } from "../db.ts";
import { type ChainObservation, applyChainObservation } from "../orders.ts";
import { type DecodedVaultEvent, VAULT_EVENTS_ABI, decodeVaultLog } from "./events.ts";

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
  /** Logs skipped because no single intent could be identified. */
  unlinked: number;
};

/**
 * Reads the cursor for one vault, creating it at a starting block if absent.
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
  // Insert then select, both inside the caller's transaction, so two workers
  // cannot create two cursors for one vault.
  await client.query(
    `INSERT INTO chain_cursors (chain_id, vault_address, last_scanned_block)
     VALUES ($1, $2, $3)
     ON CONFLICT (chain_id, vault_address) DO NOTHING`,
    [chainId.toString(), vault, startBlock.toString()],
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
 * Finds the intent an OrderCreated log belongs to.
 *
 * The vault derives orderId from a private nonce and emits no intent id, so
 * nothing on chain links an order to the intent that asked for it. The link has
 * to be made from our own records, by matching the owner and the debit ceiling
 * the event carries against intents that are still waiting for an order.
 *
 * When that matches more than one intent the link is refused rather than
 * guessed. Two intents from one owner for the same ceiling are indistinguishable
 * here, and attaching an order to the wrong one would attach a payout to the
 * wrong recipient. Refusing leaves the log unapplied and visible.
 *
 * Inputs:
 *   client - Transaction client.
 *   ownerAddress - Owner named by the event.
 *   maxDebitUsdc - Debit ceiling named by the event, in USDC native units.
 *
 * Returns:
 *   The intent id, or null when zero or several intents match.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the owner address is malformed.
 */
export async function resolveIntentId(
  client: PoolClient,
  ownerAddress: Address,
  maxDebitUsdc: bigint,
): Promise<Bytes32 | null> {
  const owner = parseAddress(ownerAddress);
  const result = await client.query<{ intent_id: string }>(
    `SELECT i.intent_id
       FROM intents i
       LEFT JOIN orders o ON o.intent_id = i.intent_id
      WHERE i.owner_address = $1
        AND i.max_debit_usdc = $2
        AND i.state = 'RECEIVED'
        AND o.order_id IS NULL
      ORDER BY i.created_at ASC
      LIMIT 2`,
    [owner, maxDebitUsdc.toString()],
  );
  if (result.rows.length !== 1) return null;
  return result.rows[0]!.intent_id as Bytes32;
}

/**
 * Builds an observation from a decoded event, given its intent.
 *
 * Inputs:
 *   event - Decoded vault event.
 *   intentId - Intent the order belongs to.
 *   ownerAddress - Order owner.
 *   chainId - Chain the log came from.
 *   vaultAddress - Vault that emitted it.
 *   txHash - Transaction the log is in.
 *   logIndex - Index of the log in that transaction.
 *
 * Returns:
 *   The observation, ready to apply.
 *
 * Errors:
 *   None.
 */
export function toObservation(
  event: DecodedVaultEvent,
  intentId: Bytes32,
  ownerAddress: Address,
  chainId: bigint,
  vaultAddress: Address,
  txHash: Bytes32,
  logIndex: number,
): ChainObservation {
  return {
    chainId,
    txHash,
    logIndex,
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
  };
}

/**
 * Reads one bounded block range of vault logs and applies what it finds.
 *
 * The cursor is read and advanced in the same transaction that applies the
 * observations, so a failure anywhere leaves the cursor where it was and the
 * range is read again. Re-reading is safe because chain_receipts makes
 * application idempotent; advancing early would lose orders permanently, so the
 * cursor is never moved on a partial pass.
 *
 * An event for an order we have never seen and cannot link to an intent is
 * counted as unlinked and left unapplied. The cursor still advances past it:
 * the log is in chain history and will not change, so blocking on it would stop
 * every later order too. Unlinked counts are the signal to look.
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

  return withTransaction(pool, async (tx) => {
    const cursor = await readCursor(tx, chainId, vaultAddress, startBlock);
    const fromBlock = cursor.lastScannedBlock + 1n;
    if (fromBlock > headBlock) {
      return { fromBlock, toBlock: cursor.lastScannedBlock, decoded: 0, applied: 0, unlinked: 0 };
    }

    const span = headBlock - fromBlock + 1n;
    const toBlock = span > MAX_BLOCK_SPAN ? fromBlock + MAX_BLOCK_SPAN - 1n : headBlock;

    const logs = await client.getLogs({
      address: parseAddress(vaultAddress),
      events: VAULT_EVENTS_ABI,
      fromBlock,
      toBlock,
    });

    let decoded = 0;
    let applied = 0;
    let unlinked = 0;

    for (const log of logs) {
      const event = decodeVaultLog(log);
      if (event === null) continue;
      decoded += 1;

      if (log.transactionHash === null || log.logIndex === null) {
        // A pending log has no position yet, so it cannot be recorded
        // idempotently. Leave it for a later pass, when it is in a block.
        continue;
      }

      const link = await resolveOrderLink(tx, event);
      if (link === null) {
        unlinked += 1;
        continue;
      }

      const observation = toObservation(
        event,
        link.intentId,
        link.ownerAddress,
        chainId,
        vaultAddress,
        log.transactionHash as Bytes32,
        log.logIndex,
      );
      const result = await applyChainObservation(tx, observation);
      if (result.applied) applied += 1;
    }

    await advanceCursor(tx, cursor, toBlock);
    return { fromBlock, toBlock, decoded, applied, unlinked };
  });
}

/**
 * Finds the intent and owner for a decoded event.
 *
 * An OrderCreated names its owner and ceiling, so it is matched to a waiting
 * intent. Every later event names only the order, so its intent and owner are
 * read from the order row that OrderCreated wrote. An event that arrives before
 * its OrderCreated therefore has nowhere to attach, which is why it is reported
 * rather than applied against invented details.
 *
 * Inputs:
 *   client - Transaction client.
 *   event - Decoded vault event.
 *
 * Returns:
 *   The intent id and owner, or null when the order cannot be identified.
 *
 * Errors:
 *   ProtocolError - If a stored address or id is malformed.
 */
async function resolveOrderLink(
  client: PoolClient,
  event: DecodedVaultEvent,
): Promise<{ intentId: Bytes32; ownerAddress: Address } | null> {
  const existing = await client.query<{ intent_id: string; owner_address: string }>(
    "SELECT intent_id, owner_address FROM orders WHERE order_id = $1",
    [event.orderId],
  );
  const row = existing.rows[0];
  if (row !== undefined) {
    return {
      intentId: row.intent_id as Bytes32,
      ownerAddress: parseAddress(row.owner_address as Address),
    };
  }

  if (event.ownerAddress === null || event.maxDebitUsdc === null) {
    // Not an OrderCreated, and no order row exists. Nothing identifies it.
    return null;
  }

  const intentId = await resolveIntentId(client, event.ownerAddress, event.maxDebitUsdc);
  if (intentId === null) return null;
  return { intentId, ownerAddress: event.ownerAddress };
}
