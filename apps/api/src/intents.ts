import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  type Address,
  type Bytes32,
  type PayoutIntent,
  ProtocolCode,
  ProtocolError,
  type RiskPreference,
  UTC_DAY_SECONDS,
  amountFromDecimalString,
  amountToDecimalString,
  assertPayoutIntent,
  normalizeRecipient,
  parseAddress,
  parseBytes32,
  recipientCommitment,
  utcDayStart,
} from "@payblo/shared";
import type { ApiCaller, PersistenceConfig } from "./config.ts";
import { lockOwner, withTransaction } from "./db.ts";

/** AES-256-GCM parameters. A 12-byte IV is the standard size for GCM. */
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

const RISK_PREFERENCES = new Set<string>(["CONSERVATIVE", "BALANCED", "AGGRESSIVE"]);

/** Request body of POST /intents. Amounts are canonical decimal strings. */
export type IntentRequest = {
  idempotencyKey: string;
  /** Raw recipient identifier. Encrypted at rest and never logged. */
  recipient: string;
  settlementAsset: string;
  maxDebitUsdc: string;
  maxFeeUsdc: string;
  minInrPaise: string;
  riskPreference: string;
  deadlineSeconds: string;
};

/** What the API returns for an intent. The recipient is never included. */
export type IntentRecord = {
  intentId: Bytes32;
  ownerAddress: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  maxDebitUsdc: bigint;
  maxFeeUsdc: bigint;
  minInrPaise: bigint;
  riskPreference: RiskPreference;
  deadlineSeconds: bigint;
  state: string;
  orderId: Bytes32 | null;
};

/** Ciphertext of a recipient identifier, with the salt that opens its commitment. */
export type SealedRecipient = {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  salt: Bytes32;
};

/**
 * Encrypts a recipient identifier so the database never holds it in clear.
 *
 * Inputs:
 *   key - 32-byte AES key from the environment.
 *   recipient - Raw identifier. It is normalized first, so what is sealed
 *   matches what the commitment was computed over.
 *   salt - 32 non-zero random bytes used by the commitment.
 *
 * Returns:
 *   ciphertext, iv and tag for AES-256-GCM, plus the salt.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the recipient is empty.
 *   Error - If the key is not 32 bytes.
 */
export function sealRecipient(key: Buffer, recipient: string, salt: Bytes32): SealedRecipient {
  if (key.length !== 32) {
    throw new Error("Recipient encryption key must be 32 bytes");
  }
  const normalized = normalizeRecipient(recipient);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(normalized, "utf8"), cipher.final()]);
  return { ciphertext, iv, tag: cipher.getAuthTag(), salt };
}

/**
 * Decrypts a recipient identifier for the payout worker.
 *
 * The result must never be logged or returned over HTTP. Only the component
 * that calls the payout provider may read it.
 *
 * Inputs:
 *   key - 32-byte AES key from the environment.
 *   sealed - Ciphertext, iv and tag as stored.
 *
 * Returns:
 *   The normalized recipient identifier.
 *
 * Errors:
 *   Error - If the key is wrong length, or the tag does not authenticate the
 *   ciphertext. A failure means the row was tampered with or the key rotated.
 */
export function openRecipient(key: Buffer, sealed: Omit<SealedRecipient, "salt">): string {
  if (key.length !== 32) {
    throw new Error("Recipient encryption key must be 32 bytes");
  }
  if (sealed.tag.length !== AUTH_TAG_BYTES) {
    throw new Error("Recipient authentication tag must be 16 bytes");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.iv);
  decipher.setAuthTag(sealed.tag);
  return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]).toString("utf8");
}

/**
 * Digests the authorized fields of a request so a replay can be told apart
 * from a different request that reuses an idempotency key.
 *
 * The raw recipient is included as its own hash, so the digest commits to the
 * recipient without storing it.
 *
 * Inputs:
 *   request - Validated request body.
 *   ownerAddress - Authenticated owner.
 *
 * Returns:
 *   Lowercase 0x-prefixed 32-byte digest.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the recipient is empty.
 */
export function requestDigest(request: IntentRequest, ownerAddress: Address): Bytes32 {
  const recipientHash = createHash("sha256")
    .update(normalizeRecipient(request.recipient), "utf8")
    .digest("hex");
  const canonical = [
    ownerAddress,
    request.idempotencyKey,
    recipientHash,
    request.settlementAsset.toLowerCase(),
    request.maxDebitUsdc,
    request.maxFeeUsdc,
    request.minInrPaise,
    request.riskPreference,
    request.deadlineSeconds,
  ].join("|");
  return `0x${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/**
 * Validates a request body and turns it into a protocol intent.
 *
 * Validation failures here are the caller's fault and are reported as
 * ProtocolError, which the route maps to 400 or 422. They are never mixed
 * with DatabaseError.
 *
 * Inputs:
 *   request - Unvalidated request body.
 *   caller - Authenticated owner. The body cannot choose a different owner.
 *   intentId - Freshly generated 32-byte intent id.
 *   commitment - Recipient commitment bound to intentId.
 *
 * Returns:
 *   A PayoutIntent that assertPayoutIntent has accepted.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If an amount is not a canonical decimal string.
 *   ProtocolError INVALID_POLICY - If riskPreference is not a known value.
 *   ProtocolError INVALID_ADDRESS - If the settlement asset is not 20 bytes.
 *   ProtocolError BUDGET_EXCEEDED, BELOW_MINIMUM, QUOTE_EXPIRED - If a ceiling,
 *   the INR minimum, or the deadline is not positive.
 */
export function toPayoutIntent(
  request: IntentRequest,
  caller: ApiCaller,
  intentId: Bytes32,
  commitment: Bytes32,
): PayoutIntent {
  if (typeof request.idempotencyKey !== "string" || request.idempotencyKey.trim().length === 0) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "idempotencyKey is required");
  }
  if (!RISK_PREFERENCES.has(request.riskPreference)) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "riskPreference must be CONSERVATIVE, BALANCED, or AGGRESSIVE",
    );
  }

  const intent: PayoutIntent = {
    intentId: parseBytes32(intentId),
    owner: caller.ownerAddress,
    recipientCommitment: parseBytes32(commitment),
    settlementAsset: parseAddress(request.settlementAsset),
    maxDebitUsdc: amountFromDecimalString(request.maxDebitUsdc),
    maxFeeUsdc: amountFromDecimalString(request.maxFeeUsdc),
    minInrPaise: amountFromDecimalString(request.minInrPaise),
    riskPreference: request.riskPreference as RiskPreference,
    deadline: amountFromDecimalString(request.deadlineSeconds),
  };

  assertPayoutIntent(intent);
  if (intent.maxFeeUsdc > intent.maxDebitUsdc) {
    throw new ProtocolError(
      ProtocolCode.FEE_EXCEEDED,
      "maxFeeUsdc cannot exceed maxDebitUsdc",
    );
  }
  return intent;
}

/**
 * Maps a database row to the shape the API returns.
 *
 * Inputs:
 *   row - One row of the intents table joined to its order id, if any.
 *
 * Returns:
 *   The intent record. Amounts are bigint, parsed from NUMERIC strings.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If a stored amount is not canonical.
 *   ProtocolError INVALID_ADDRESS - If a stored hex value has the wrong width.
 */
function rowToIntentRecord(row: {
  intent_id: string;
  owner_address: string;
  recipient_commitment: string;
  settlement_asset: string;
  max_debit_usdc: string;
  max_fee_usdc: string;
  min_inr_paise: string;
  risk_preference: string;
  deadline_seconds: string;
  state: string;
  order_id: string | null;
}): IntentRecord {
  return {
    intentId: parseBytes32(row.intent_id),
    ownerAddress: parseAddress(row.owner_address),
    recipientCommitment: parseBytes32(row.recipient_commitment),
    settlementAsset: parseAddress(row.settlement_asset),
    maxDebitUsdc: amountFromDecimalString(row.max_debit_usdc),
    maxFeeUsdc: amountFromDecimalString(row.max_fee_usdc),
    minInrPaise: amountFromDecimalString(row.min_inr_paise),
    riskPreference: row.risk_preference as RiskPreference,
    deadlineSeconds: amountFromDecimalString(row.deadline_seconds),
    state: row.state,
    orderId: row.order_id === null ? null : parseBytes32(row.order_id),
  };
}

const SELECT_INTENT = `
  SELECT i.intent_id, i.owner_address, i.recipient_commitment, i.settlement_asset,
         i.max_debit_usdc::text AS max_debit_usdc, i.max_fee_usdc::text AS max_fee_usdc,
         i.min_inr_paise::text AS min_inr_paise, i.risk_preference,
         i.deadline_seconds::text AS deadline_seconds, i.state, i.request_digest,
         o.order_id
    FROM intents i
    LEFT JOIN orders o ON o.intent_id = i.intent_id
`;

/**
 * Reads the intent stored for one owner and idempotency key.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   ownerId - Authenticated owner scope.
 *   idempotencyKey - Key the caller sent.
 *
 * Returns:
 *   The intent and the digest of the request that created it, or null.
 *
 * Errors: None. A driver failure propagates unchanged.
 */
async function findByIdempotencyKey(
  client: Pool | PoolClient,
  ownerId: string,
  idempotencyKey: string,
): Promise<{ record: IntentRecord; requestDigest: string } | null> {
  const result = await client.query(
    `${SELECT_INTENT} WHERE i.owner_id = $1 AND i.idempotency_key = $2`,
    [ownerId, idempotencyKey],
  );
  const row = result.rows[0];
  if (row === undefined) {
    return null;
  }
  return { record: rowToIntentRecord(row), requestDigest: row.request_digest };
}

/**
 * Sums the debit already authorized for an owner in the current UTC day.
 *
 * Inputs:
 *   client - Client inside an open transaction that already holds the owner lock.
 *   ownerId - Authenticated owner scope.
 *   nowSeconds - Current unix time in seconds.
 *
 * Returns:
 *   Total maxDebitUsdc of non-rejected intents created since UTC midnight.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If the stored sum is not canonical.
 */
async function dailyDebitUsdc(
  client: PoolClient,
  ownerId: string,
  nowSeconds: bigint,
): Promise<bigint> {
  const dayStart = utcDayStart(nowSeconds);
  const result = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(max_debit_usdc), 0)::text AS total
       FROM intents
      WHERE owner_id = $1
        AND state <> 'REJECTED'
        AND created_at >= to_timestamp($2)`,
    [ownerId, dayStart.toString()],
  );
  return amountFromDecimalString(result.rows[0]?.total ?? "0");
}

/**
 * Records a customer authorization exactly once.
 *
 * The same owner and idempotency key always resolve to the same intent. A
 * replay returns the stored row; the same key with different fields is a
 * conflict, because authorizing a second, different payout under one key
 * would be a silent duplicate. Two concurrent requests race on the unique
 * constraint and both end up with the single row that won.
 *
 * The daily cap is checked under a per-owner advisory lock in the same
 * transaction as the insert, so two concurrent requests cannot both pass a
 * check that only one of them fits inside.
 *
 * This does not move funds or create an order. SettlementVault requires the
 * customer's own account to call createAndLockOrder, so the order id appears
 * only when that transaction is observed on chain.
 *
 * Inputs:
 *   pool - Open connection pool.
 *   config - Persistence settings, for the encryption key and the daily cap.
 *   caller - Authenticated owner.
 *   request - Unvalidated request body.
 *   nowSeconds - Current unix time in seconds, for the UTC day boundary.
 *
 * Returns:
 *   record - The stored intent.
 *   replayed - True when an existing row was returned rather than inserted.
 *
 * Errors:
 *   ProtocolError - Any validation failure from toPayoutIntent, or
 *   BUDGET_EXCEEDED when the request would pass the owner's daily cap.
 *   IdempotencyConflictError - If the key was used with different fields.
 *   DatabaseError - If a connection could not be acquired.
 */
export async function createIntent(
  pool: Pool,
  config: PersistenceConfig,
  caller: ApiCaller,
  request: IntentRequest,
  nowSeconds: bigint,
): Promise<{ record: IntentRecord; replayed: boolean }> {
  const digest = requestDigest(request, caller.ownerAddress);

  const existing = await findByIdempotencyKey(pool, caller.ownerId, request.idempotencyKey);
  if (existing !== null) {
    if (existing.requestDigest !== digest) {
      throw new IdempotencyConflictError();
    }
    return { record: existing.record, replayed: true };
  }

  const intentId = `0x${randomBytes(32).toString("hex")}` as Bytes32;
  const salt = `0x${randomBytes(32).toString("hex")}` as Bytes32;
  // randomBytes(32) is zero with negligible probability, but the protocol
  // rejects a zero salt, so this is checked rather than assumed.
  if (salt === `0x${"00".repeat(32)}`) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Generated salt was zero");
  }

  const commitment = recipientCommitment(intentId, request.recipient, salt);
  const intent = toPayoutIntent(request, caller, intentId, commitment);
  const sealed = sealRecipient(config.recipientKey, request.recipient, salt);

  return withTransaction(pool, async (client) => {
    await lockOwner(client, caller.ownerId);

    const spent = await dailyDebitUsdc(client, caller.ownerId, nowSeconds);
    if (spent + intent.maxDebitUsdc > config.maxDailyDebitUsdc) {
      throw new ProtocolError(
        ProtocolCode.BUDGET_EXCEEDED,
        "Request would exceed the authorized debit for this UTC day",
      );
    }

    // A savepoint, so a unique violation below rolls back only the insert.
    // Without it the violation aborts the whole transaction and the lookup
    // of the concurrent winner fails with "current transaction is aborted".
    await client.query("SAVEPOINT insert_intent");
    try {
      await client.query(
        `INSERT INTO intents (
           intent_id, owner_id, owner_address, idempotency_key, request_digest,
           recipient_commitment, recipient_ciphertext, recipient_iv, recipient_tag,
           recipient_salt, settlement_asset, max_debit_usdc, max_fee_usdc,
           min_inr_paise, risk_preference, deadline_seconds
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          intent.intentId,
          caller.ownerId,
          intent.owner,
          request.idempotencyKey,
          digest,
          intent.recipientCommitment,
          sealed.ciphertext,
          sealed.iv,
          sealed.tag,
          sealed.salt,
          intent.settlementAsset,
          amountToDecimalString(intent.maxDebitUsdc),
          amountToDecimalString(intent.maxFeeUsdc),
          amountToDecimalString(intent.minInrPaise),
          intent.riskPreference,
          amountToDecimalString(intent.deadline),
        ],
      );
    } catch (error) {
      await client.query("ROLLBACK TO SAVEPOINT insert_intent");
      if (isUniqueViolation(error, "intents_owner_idempotency_key")) {
        // A concurrent request inserted first. Return that row so both callers
        // see one intent instead of two authorizations.
        const winner = await findByIdempotencyKey(
          client,
          caller.ownerId,
          request.idempotencyKey,
        );
        if (winner === null) {
          throw error;
        }
        if (winner.requestDigest !== digest) {
          throw new IdempotencyConflictError();
        }
        return { record: winner.record, replayed: true };
      }
      throw error;
    }

    const stored = await findByIdempotencyKey(client, caller.ownerId, request.idempotencyKey);
    if (stored === null) {
      throw new Error("Intent disappeared inside its own transaction");
    }
    return { record: stored.record, replayed: false };
  });
}

/**
 * Raised when one idempotency key is reused for a different request.
 *
 * Inputs: none.
 *
 * Returns:
 *   An Error named IdempotencyConflictError.
 *
 * Errors: None.
 */
export class IdempotencyConflictError extends Error {
  constructor() {
    super("This idempotency key was already used with different fields");
    this.name = "IdempotencyConflictError";
  }
}

/**
 * Reports whether a driver error is a unique violation on a named constraint.
 *
 * Inputs:
 *   error - Error thrown by the driver.
 *   constraint - Constraint or index name to match. Omit to match any.
 *
 * Returns:
 *   True for PostgreSQL error 23505 on that constraint.
 *
 * Errors: None.
 */
export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const candidate = error as { code?: unknown; constraint?: unknown };
  if (candidate.code !== "23505") {
    return false;
  }
  if (constraint === undefined) {
    return true;
  }
  return candidate.constraint === constraint;
}

/** Seconds in a UTC day, re-exported so callers do not reach past this module. */
export { UTC_DAY_SECONDS };
