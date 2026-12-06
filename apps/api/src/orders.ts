import type { Pool, PoolClient } from "pg";
import {
  type Address,
  type Bytes32,
  type OrderState,
  ProtocolCode,
  ProtocolError,
  type ProviderStatus,
  amountFromDecimalString,
  amountToDecimalString,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";
import { isUniqueViolation } from "./intents.ts";

/** One observed chain effect, as EX02 will supply it. */
export type ChainObservation = {
  chainId: bigint;
  txHash: Bytes32;
  logIndex: number;
  /** Block the log is in. Used to order observations and reject stale ones. */
  blockNumber: bigint;
  blockHash: Bytes32;
  /** Index of the transaction inside its block. Part of the ordering key. */
  txIndex: number;
  kind: string;
  orderId: Bytes32;
  intentId: Bytes32;
  ownerAddress: Address;
  vaultAddress: Address;
  state: OrderState;
  attempt: bigint;
  settlerAddress: Address | null;
  providerRefHash: Bytes32 | null;
  providerStatus: ProviderStatus;
  terminalFailureVerified: boolean;
  /** False when this event's own args do not name an attempt; the stored value stays. */
  setsAttempt: boolean;
  /** False when this event's own args do not name a settler; the stored value stays. */
  setsSettler: boolean;
  /** False when this event's own args do not name a provider ref; the stored value stays. */
  setsProviderRefHash: boolean;
  /** True for the events that mark progress on a specific attempt. */
  recordsAttempt: boolean;
};

export type OrderProjection = {
  orderId: Bytes32;
  intentId: Bytes32;
  ownerAddress: Address;
  state: OrderState;
  attempt: bigint;
  settlerAddress: Address | null;
  providerRefHash: Bytes32 | null;
  providerStatus: ProviderStatus;
  terminalFailureVerified: boolean;
  chainId: bigint;
  vaultAddress: Address;
  observedAt: string;
};

export type AttemptRecord = {
  attemptNumber: bigint;
  settlerAddress: Address;
  providerRefHash: Bytes32 | null;
  providerStatus: ProviderStatus;
  createdAt: string;
};

export type ReceiptRecord = {
  chainId: bigint;
  txHash: Bytes32;
  logIndex: number;
  kind: string;
  observedAt: string;
};

/** What GET /orders/:id returns. Never includes a recipient identifier. */
export type OrderView = {
  /** Present once the vault has created the order. */
  order: OrderProjection | null;
  intent: {
    intentId: Bytes32;
    ownerAddress: Address;
    recipientCommitment: Bytes32;
    settlementAsset: Address;
    maxDebitUsdc: bigint;
    maxFeeUsdc: bigint;
    minInrPaise: bigint;
    riskPreference: string;
    deadlineSeconds: bigint;
    state: string;
  };
  attempts: AttemptRecord[];
  receipts: ReceiptRecord[];
};

/**
 * Raised when an attempt number is already recorded for an order.
 *
 * Inputs:
 *   orderId - Order the attempt belongs to.
 *   attemptNumber - Attempt that already exists.
 *
 * Returns:
 *   An Error named DuplicateAttemptError.
 *
 * Errors: None.
 */
export class DuplicateAttemptError extends Error {
  constructor(orderId: string, attemptNumber: bigint) {
    super(`Attempt ${attemptNumber} already exists for order ${orderId}`);
    this.name = "DuplicateAttemptError";
  }
}

/**
 * Raised when an observation's owner, intent, chain or vault does not match
 * what is already recorded for that order id.
 *
 * Inputs:
 *   orderId - Order the mismatched observation named.
 *
 * Returns:
 *   An Error named OrderIdentityMismatchError.
 *
 * Errors: None.
 */
export class OrderIdentityMismatchError extends Error {
  constructor(orderId: string) {
    super(
      `Observation for order ${orderId} does not match its recorded owner, intent, chain, or vault`,
    );
    this.name = "OrderIdentityMismatchError";
  }
}

/**
 * Applies one observed chain effect to the order projection.
 *
 * The chain receipt is inserted first. If that log was already recorded the
 * call stops and reports applied: false, so re-reading a block cannot move
 * the projection twice. The order row then only ever moves forward: its
 * block number, transaction index and log index are a high-water mark, and
 * an observation whose position is not strictly after that mark is left
 * unapplied rather than overwriting newer state with older state. A field an
 * event's own args do not name (observation.setsSettler and friends) is left
 * exactly as stored, matching what the vault's own function body did to it.
 *
 * Inputs:
 *   client - Client inside an open transaction. The receipt and the order
 *   must move together, so a pool is not accepted.
 *   observation - Order state as read from the vault, plus the log it came from.
 *
 * Returns:
 *   applied - False when this log had already been recorded, or when its
 *   block position is not after what is already applied for this order.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an id or address has the wrong width.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount is out of uint256 range.
 *   ProtocolError INVALID_POLICY - If logIndex or txIndex is not a
 *   non-negative integer.
 *   OrderIdentityMismatchError - If this order id is already recorded under
 *   a different owner, intent, chain, or vault.
 *   ProtocolError DUPLICATE_PROVIDER_REF - If recording this attempt would
 *   reuse a provider reference already bound to a different order or attempt.
 */
export async function applyChainObservation(
  client: PoolClient,
  observation: ChainObservation,
): Promise<{ applied: boolean }> {
  const orderId = parseBytes32(observation.orderId);
  const intentId = parseBytes32(observation.intentId);
  const ownerAddress = parseAddress(observation.ownerAddress);
  const vaultAddress = parseAddress(observation.vaultAddress);
  const blockHash = parseBytes32(observation.blockHash);
  const settler =
    observation.settlerAddress === null ? null : parseAddress(observation.settlerAddress);
  const providerRefHash =
    observation.providerRefHash === null ? null : parseBytes32(observation.providerRefHash);

  if (observation.logIndex < 0 || !Number.isInteger(observation.logIndex)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "logIndex must be a non-negative integer");
  }
  if (observation.txIndex < 0 || !Number.isInteger(observation.txIndex)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "txIndex must be a non-negative integer");
  }

  const existing = await client.query<{
    intent_id: string;
    owner_address: string;
    chain_id: string;
    vault_address: string;
  }>(
    `SELECT intent_id, owner_address, chain_id::text AS chain_id, vault_address
       FROM orders WHERE order_id = $1`,
    [orderId],
  );
  const existingRow = existing.rows[0];
  if (existingRow !== undefined) {
    if (
      existingRow.intent_id !== intentId ||
      existingRow.owner_address !== ownerAddress ||
      existingRow.chain_id !== amountToDecimalString(observation.chainId) ||
      existingRow.vault_address !== vaultAddress
    ) {
      throw new OrderIdentityMismatchError(orderId);
    }
  } else {
    // The high-water mark columns are left to their defaults, which sit
    // strictly before any real block position, so the update below always
    // applies even for this order's very first observation.
    await client.query(
      `INSERT INTO orders (
         order_id, intent_id, owner_address, state, attempt, settler_address,
         provider_ref_hash, provider_status, terminal_failure_verified,
         chain_id, vault_address, observed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, now())
       ON CONFLICT (order_id) DO NOTHING`,
      [
        orderId,
        intentId,
        ownerAddress,
        observation.state,
        amountToDecimalString(observation.attempt),
        settler,
        providerRefHash,
        observation.providerStatus,
        observation.terminalFailureVerified,
        amountToDecimalString(observation.chainId),
        vaultAddress,
      ],
    );
  }

  const receipt = await client.query(
    `INSERT INTO chain_receipts (chain_id, tx_hash, log_index, order_id, kind, block_number, block_hash, tx_index)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING`,
    [
      amountToDecimalString(observation.chainId),
      parseBytes32(observation.txHash),
      observation.logIndex,
      orderId,
      observation.kind,
      amountToDecimalString(observation.blockNumber),
      blockHash,
      observation.txIndex,
    ],
  );

  if (receipt.rowCount === 0) {
    return { applied: false };
  }

  const updated = await client.query<{ settler_address: string | null; attempt: string }>(
    `UPDATE orders
        SET state = $2,
            attempt = CASE WHEN $8 THEN $3 ELSE attempt END,
            settler_address = CASE WHEN $9 THEN $4 ELSE settler_address END,
            provider_ref_hash = CASE WHEN $10 THEN $5 ELSE provider_ref_hash END,
            provider_status = $6,
            terminal_failure_verified = $7,
            last_block_number = $11,
            last_tx_index = $12,
            last_log_index = $13,
            observed_at = now()
      WHERE order_id = $1
        AND (last_block_number, last_tx_index, last_log_index) < ($11, $12, $13)
      RETURNING settler_address, attempt::text AS attempt`,
    [
      orderId,
      observation.state,
      amountToDecimalString(observation.attempt),
      settler,
      providerRefHash,
      observation.providerStatus,
      observation.terminalFailureVerified,
      observation.setsAttempt,
      observation.setsSettler,
      observation.setsProviderRefHash,
      amountToDecimalString(observation.blockNumber),
      observation.txIndex,
      observation.logIndex,
    ],
  );

  const updatedRow = updated.rows[0];
  if (updatedRow === undefined) {
    // The log is newly recorded, but its block position is not after what is
    // already applied for this order: a stale or out-of-order replay.
    return { applied: false };
  }

  if (observation.recordsAttempt && updatedRow.settler_address !== null) {
    try {
      await client.query(
        `INSERT INTO attempts (order_id, attempt_number, settler_address, provider_ref_hash, provider_status)
         VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (order_id, attempt_number) DO UPDATE
           SET settler_address = EXCLUDED.settler_address,
               provider_ref_hash = COALESCE(EXCLUDED.provider_ref_hash, attempts.provider_ref_hash),
               provider_status = EXCLUDED.provider_status`,
        [
          orderId,
          updatedRow.attempt,
          updatedRow.settler_address,
          providerRefHash,
          observation.providerStatus,
        ],
      );
    } catch (error) {
      if (isUniqueViolation(error, "attempts_provider_ref_hash")) {
        throw new ProtocolError(
          ProtocolCode.DUPLICATE_PROVIDER_REF,
          "Provider reference was already used",
        );
      }
      throw error;
    }
  }

  await client.query("UPDATE intents SET state = 'ORDER_OPEN' WHERE intent_id = $1", [intentId]);

  return { applied: true };
}

/**
 * Records a vault log the observer could not safely apply.
 *
 * The cursor still advances past a log like this, because it is already in
 * chain history and will not change; this is the durable reconciliation
 * trail so that choice is never silent. Idempotent against a re-scan of the
 * same range.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   observation.chainId - Chain the log came from.
 *   observation.txHash - Transaction the log is in.
 *   observation.logIndex - Index of the log in that transaction.
 *   observation.kind - Event name, when it decoded to a known one.
 *   observation.orderId - Order the log named, when it named one.
 *   observation.reason - Why it could not be applied.
 *
 * Returns: nothing.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function recordUnresolvedObservation(
  client: Pool | PoolClient,
  observation: {
    chainId: bigint;
    txHash: Bytes32;
    logIndex: number;
    kind: string;
    orderId?: Bytes32 | null;
    reason: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO unresolved_observations (chain_id, tx_hash, log_index, kind, order_id, reason)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING`,
    [
      amountToDecimalString(observation.chainId),
      parseBytes32(observation.txHash),
      observation.logIndex,
      observation.kind,
      observation.orderId == null ? null : parseBytes32(observation.orderId),
      observation.reason,
    ],
  );
}

/**
 * Counts observations still waiting on reconciliation.
 *
 * Inputs:
 *   pool - Open connection pool.
 *
 * Returns:
 *   The number of rows in unresolved_observations. Zero means the observer
 *   has not seen a log it could not apply.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function countUnresolvedObservations(pool: Pool): Promise<number> {
  const result = await pool.query<{ total: string }>(
    "SELECT count(*)::text AS total FROM unresolved_observations",
  );
  return Number(result.rows[0]?.total ?? "0");
}

/**
 * Records one payout-provider callback or status read.
 *
 * The unique (provider, providerEventId) makes a duplicate or out-of-order
 * read a no-op, the same guarantee chain_receipts gives the chain side. Only
 * a digest of what the provider reported is kept; the raw recipient
 * identifier never reaches this table.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   event.provider - Provider name, e.g. "cashfree".
 *   event.providerEventId - The provider's own id for this read.
 *   event.providerRefHash - keccak256 binding this event to an attempt's
 *   providerRefHash.
 *   event.providerStatus - Status this read reported.
 *   event.payloadDigest - Digest of what the provider reported.
 *
 * Returns: nothing.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function recordProviderEvent(
  client: Pool | PoolClient,
  event: {
    provider: string;
    providerEventId: string;
    providerRefHash: Bytes32;
    providerStatus: ProviderStatus;
    payloadDigest: Bytes32;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO provider_events (
       provider, provider_event_id, provider_ref_hash, provider_status, payload_digest
     ) VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (provider, provider_event_id) DO NOTHING`,
    [
      event.provider,
      event.providerEventId,
      parseBytes32(event.providerRefHash),
      event.providerStatus,
      parseBytes32(event.payloadDigest),
    ],
  );
}

/**
 * Records one settlement attempt.
 *
 * The database enforces what assertNextAttempt enforces in memory: an attempt
 * number is used once per order. It also enforces that a provider reference
 * is never reused, for any order or attempt, which is what stops one transfer
 * id standing for two payouts.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   attempt.orderId - Order the attempt belongs to.
 *   attempt.attemptNumber - Attempt id, which must be positive.
 *   attempt.settlerAddress - Settler assigned for this attempt.
 *   attempt.providerRefHash - Provider-scoped reference hash, once bound.
 *   attempt.providerStatus - Provider status, NONE until a transfer starts.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DuplicateAttemptError - If that attempt number already exists.
 *   ProtocolError DUPLICATE_PROVIDER_REF - If the reference was already used.
 *   ProtocolError ATTEMPT_NOT_INCREASING - If the attempt number is zero.
 */
export async function recordAttempt(
  client: Pool | PoolClient,
  attempt: {
    orderId: Bytes32;
    attemptNumber: bigint;
    settlerAddress: Address;
    providerRefHash?: Bytes32 | null;
    providerStatus?: ProviderStatus;
  },
): Promise<void> {
  if (attempt.attemptNumber <= 0n) {
    throw new ProtocolError(
      ProtocolCode.ATTEMPT_NOT_INCREASING,
      "An attempt number must be positive",
    );
  }

  try {
    await client.query(
      `INSERT INTO attempts (
         order_id, attempt_number, settler_address, provider_ref_hash, provider_status
       ) VALUES ($1,$2,$3,$4,COALESCE($5,'NONE'))`,
      [
        parseBytes32(attempt.orderId),
        amountToDecimalString(attempt.attemptNumber),
        parseAddress(attempt.settlerAddress),
        attempt.providerRefHash == null ? null : parseBytes32(attempt.providerRefHash),
        attempt.providerStatus ?? null,
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "attempts_pkey")) {
      throw new DuplicateAttemptError(attempt.orderId, attempt.attemptNumber);
    }
    if (isUniqueViolation(error, "attempts_provider_ref_hash")) {
      throw new ProtocolError(
        ProtocolCode.DUPLICATE_PROVIDER_REF,
        "Provider reference was already used",
      );
    }
    throw error;
  }
}

/**
 * Reads everything the API shows for one order.
 *
 * The id may be an order id or an intent id, because the vault assigns the
 * order id and a caller only holds the intent id until the order exists on
 * chain. Nothing in the result reveals a recipient identifier.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   id - 32-byte order id or intent id.
 *
 * Returns:
 *   The intent, the order projection when the chain has one, every recorded
 *   attempt, and the chain receipts behind the projection. Null when neither
 *   an order nor an intent has that id.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the id is not 32 bytes of hex.
 */
export async function readOrderView(
  client: Pool | PoolClient,
  id: string,
): Promise<OrderView | null> {
  const key = parseBytes32(id);

  const intentResult = await client.query(
    `SELECT i.intent_id, i.owner_address, i.recipient_commitment, i.settlement_asset,
            i.max_debit_usdc::text AS max_debit_usdc, i.max_fee_usdc::text AS max_fee_usdc,
            i.min_inr_paise::text AS min_inr_paise, i.risk_preference,
            i.deadline_seconds::text AS deadline_seconds, i.state
       FROM intents i
       LEFT JOIN orders o ON o.intent_id = i.intent_id
      WHERE i.intent_id = $1 OR o.order_id = $1`,
    [key],
  );
  const intentRow = intentResult.rows[0];
  if (intentRow === undefined) {
    return null;
  }

  const orderResult = await client.query(
    `SELECT order_id, intent_id, owner_address, state, attempt::text AS attempt,
            settler_address, provider_ref_hash, provider_status,
            terminal_failure_verified, chain_id::text AS chain_id, vault_address,
            observed_at
       FROM orders
      WHERE intent_id = $1`,
    [intentRow.intent_id],
  );
  const orderRow = orderResult.rows[0];

  const order: OrderProjection | null =
    orderRow === undefined
      ? null
      : {
          orderId: parseBytes32(orderRow.order_id),
          intentId: parseBytes32(orderRow.intent_id),
          ownerAddress: parseAddress(orderRow.owner_address),
          state: orderRow.state as OrderState,
          attempt: amountFromDecimalString(orderRow.attempt),
          settlerAddress:
            orderRow.settler_address === null ? null : parseAddress(orderRow.settler_address),
          providerRefHash:
            orderRow.provider_ref_hash === null
              ? null
              : parseBytes32(orderRow.provider_ref_hash),
          providerStatus: orderRow.provider_status as ProviderStatus,
          terminalFailureVerified: orderRow.terminal_failure_verified,
          chainId: amountFromDecimalString(orderRow.chain_id),
          vaultAddress: parseAddress(orderRow.vault_address),
          observedAt: new Date(orderRow.observed_at).toISOString(),
        };

  let attempts: AttemptRecord[] = [];
  let receipts: ReceiptRecord[] = [];

  if (order !== null) {
    const attemptRows = await client.query(
      `SELECT attempt_number::text AS attempt_number, settler_address,
              provider_ref_hash, provider_status, created_at
         FROM attempts
        WHERE order_id = $1
        ORDER BY attempt_number`,
      [order.orderId],
    );
    attempts = attemptRows.rows.map((row) => ({
      attemptNumber: amountFromDecimalString(row.attempt_number),
      settlerAddress: parseAddress(row.settler_address),
      providerRefHash:
        row.provider_ref_hash === null ? null : parseBytes32(row.provider_ref_hash),
      providerStatus: row.provider_status as ProviderStatus,
      createdAt: new Date(row.created_at).toISOString(),
    }));

    const receiptRows = await client.query(
      `SELECT chain_id::text AS chain_id, tx_hash, log_index, kind, observed_at
         FROM chain_receipts
        WHERE order_id = $1
        ORDER BY observed_at, log_index`,
      [order.orderId],
    );
    receipts = receiptRows.rows.map((row) => ({
      chainId: amountFromDecimalString(row.chain_id),
      txHash: parseBytes32(row.tx_hash),
      logIndex: row.log_index,
      kind: row.kind,
      observedAt: new Date(row.observed_at).toISOString(),
    }));
  }

  return {
    order,
    intent: {
      intentId: parseBytes32(intentRow.intent_id),
      ownerAddress: parseAddress(intentRow.owner_address),
      recipientCommitment: parseBytes32(intentRow.recipient_commitment),
      settlementAsset: parseAddress(intentRow.settlement_asset),
      maxDebitUsdc: amountFromDecimalString(intentRow.max_debit_usdc),
      maxFeeUsdc: amountFromDecimalString(intentRow.max_fee_usdc),
      minInrPaise: amountFromDecimalString(intentRow.min_inr_paise),
      riskPreference: intentRow.risk_preference,
      deadlineSeconds: amountFromDecimalString(intentRow.deadline_seconds),
      state: intentRow.state,
    },
    attempts,
    receipts,
  };
}

/** What START_PAYOUT and RECONCILE_ATTEMPT need to act on one order, including the sealed recipient. Never serialized over HTTP. */
export type PayoutOrder = {
  orderId: Bytes32;
  intentId: Bytes32;
  state: OrderState;
  attempt: bigint;
  settlerAddress: Address | null;
  chainId: bigint;
  vaultAddress: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  sealedRecipient: { ciphertext: Buffer; iv: Buffer; tag: Buffer };
};

/**
 * Reads one order joined with the intent fields a payout needs: the
 * recipient's sealed ciphertext and the invariant fields (recipient
 * commitment, settlement asset) a quote does not carry.
 *
 * Unlike readOrderView, this is never returned over HTTP: the sealed
 * recipient it carries must only reach openRecipient, inside the process
 * that calls the payout provider.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   orderId - Order to read.
 *
 * Returns:
 *   The order for payout, or null when no order with that id exists.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function readOrderForPayout(
  client: Pool | PoolClient,
  orderId: Bytes32,
): Promise<PayoutOrder | null> {
  const result = await client.query(
    `SELECT o.order_id, o.intent_id, o.state, o.attempt::text AS attempt,
            o.settler_address, o.chain_id::text AS chain_id, o.vault_address,
            i.recipient_commitment, i.settlement_asset,
            i.recipient_ciphertext, i.recipient_iv, i.recipient_tag
       FROM orders o
       JOIN intents i ON i.intent_id = o.intent_id
      WHERE o.order_id = $1`,
    [parseBytes32(orderId)],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    orderId: parseBytes32(row.order_id),
    intentId: parseBytes32(row.intent_id),
    state: row.state as OrderState,
    attempt: amountFromDecimalString(row.attempt),
    settlerAddress: row.settler_address === null ? null : parseAddress(row.settler_address),
    chainId: amountFromDecimalString(row.chain_id),
    vaultAddress: parseAddress(row.vault_address),
    recipientCommitment: parseBytes32(row.recipient_commitment),
    settlementAsset: parseAddress(row.settlement_asset),
    sealedRecipient: {
      ciphertext: row.recipient_ciphertext,
      iv: row.recipient_iv,
      tag: row.recipient_tag,
    },
  };
}

/**
 * Lists the order and attempt of every order currently in one state.
 *
 * For RECONCILE_ATTEMPT's ticker: nothing pushes a status change from
 * Cashfree, so a periodic scan is what notices a reconciling order exists
 * at all, the same reason OBSERVE_ORDER is polled rather than triggered.
 *
 * Inputs:
 *   pool - Database pool.
 *   state - State to match, e.g. "RECONCILING".
 *
 * Returns:
 *   Order and attempt pairs currently in that state.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function listOrderAttemptsByState(
  pool: Pool,
  state: OrderState,
): Promise<Array<{ orderId: Bytes32; attempt: bigint }>> {
  const result = await pool.query<{ order_id: string; attempt: string }>(
    `SELECT order_id, attempt::text AS attempt FROM orders WHERE state = $1`,
    [state],
  );
  return result.rows.map((row) => ({
    orderId: parseBytes32(row.order_id),
    attempt: amountFromDecimalString(row.attempt),
  }));
}

/**
 * Finds the order and attempt a provider reference is bound to.
 *
 * Reads attempts.provider_ref_hash, which the observer fills from
 * PaymentInitiated. A webhook arriving before the observer has applied that
 * event finds nothing here; RECONCILE_ATTEMPT's ticker still covers the
 * order, so that is a delay, not a loss.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   providerRefHash - Reference hash, from providerRefHashFor.
 *
 * Returns:
 *   The order and attempt, or null when no attempt carries that reference.
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function findAttemptByProviderRef(
  client: Pool | PoolClient,
  providerRefHash: Bytes32,
): Promise<{ orderId: Bytes32; attempt: bigint } | null> {
  const result = await client.query<{ order_id: string; attempt_number: string }>(
    `SELECT order_id, attempt_number::text AS attempt_number
       FROM attempts
      WHERE provider_ref_hash = $1`,
    [parseBytes32(providerRefHash)],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    orderId: parseBytes32(row.order_id),
    attempt: amountFromDecimalString(row.attempt_number),
  };
}
