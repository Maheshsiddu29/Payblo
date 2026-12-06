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
 * Applies one observed chain effect to the order projection.
 *
 * The chain receipt is inserted first. If that log was already recorded the
 * call stops and reports applied: false, so re-reading a block cannot move
 * the projection twice or overwrite newer state with older state. The caller
 * is responsible for supplying observations in chain order.
 *
 * Inputs:
 *   client - Client inside an open transaction. The receipt and the order
 *   must move together, so a pool is not accepted.
 *   observation - Order state as read from the vault, plus the log it came from.
 *
 * Returns:
 *   applied - False when this log had already been recorded.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an id or address has the wrong width.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount is out of uint256 range.
 *   Error - If the intent referenced does not exist, since an order must
 *   belong to an authorization this API recorded.
 */
export async function applyChainObservation(
  client: PoolClient,
  observation: ChainObservation,
): Promise<{ applied: boolean }> {
  const orderId = parseBytes32(observation.orderId);
  const intentId = parseBytes32(observation.intentId);
  const ownerAddress = parseAddress(observation.ownerAddress);
  const vaultAddress = parseAddress(observation.vaultAddress);
  const settler =
    observation.settlerAddress === null ? null : parseAddress(observation.settlerAddress);
  const providerRefHash =
    observation.providerRefHash === null ? null : parseBytes32(observation.providerRefHash);

  if (observation.logIndex < 0 || !Number.isInteger(observation.logIndex)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "logIndex must be a non-negative integer");
  }

  // The order row has to exist before the receipt can reference it, but the
  // receipt is what makes the application idempotent. Insert the order first
  // with ON CONFLICT, then let the receipt decide whether to keep the update.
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

  const receipt = await client.query(
    `INSERT INTO chain_receipts (chain_id, tx_hash, log_index, order_id, kind)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (chain_id, tx_hash, log_index) DO NOTHING`,
    [
      amountToDecimalString(observation.chainId),
      parseBytes32(observation.txHash),
      observation.logIndex,
      orderId,
      observation.kind,
    ],
  );

  if (receipt.rowCount === 0) {
    return { applied: false };
  }

  await client.query(
    `UPDATE orders
        SET state = $2, attempt = $3, settler_address = $4, provider_ref_hash = $5,
            provider_status = $6, terminal_failure_verified = $7, observed_at = now()
      WHERE order_id = $1`,
    [
      orderId,
      observation.state,
      amountToDecimalString(observation.attempt),
      settler,
      providerRefHash,
      observation.providerStatus,
      observation.terminalFailureVerified,
    ],
  );

  await client.query("UPDATE intents SET state = 'ORDER_OPEN' WHERE intent_id = $1", [intentId]);

  return { applied: true };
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
