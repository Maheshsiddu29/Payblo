import type { Pool, PoolClient } from "pg";
import {
  type Address,
  type Bytes32,
  type Quote,
  type Signature,
  amountToDecimalString,
  hashQuote,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";
import { isUniqueViolation } from "./intents.ts";

/** Raised when the same signed quote (by digest) is recorded twice. */
export class DuplicateQuoteError extends Error {
  quoteDigest: Bytes32;

  constructor(quoteDigest: Bytes32) {
    super(`Quote ${quoteDigest} was already recorded`);
    this.name = "DuplicateQuoteError";
    this.quoteDigest = quoteDigest;
  }
}

/** The assigned economics for one order's attempt, as EX04's quote-assign relay persisted them. */
export type QuoteRecord = {
  orderId: Bytes32;
  attemptNumber: bigint;
  settlerAddress: Address;
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
};

/**
 * Persists a signed quote once its signature has been verified and the
 * assignQuote call that carries it has been relayed.
 *
 * This is evidence of what was assigned, kept so a later attestation can
 * read back feeUsdc and amountInrPaise: neither is stored on chain (see
 * docs/PROTOCOL.md and SettlementVault's Order struct, which keeps only the
 * ceilings). The caller must have already verified the signature; this
 * function does not re-verify it, the same division of labor
 * buildAssignQuoteCall and its callers already use.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   domain - chainId and verifyingContract the quote was signed against,
 *   for the digest this row is keyed on.
 *   quote - The assigned Quote.
 *   signature - The settler's signature over it.
 *
 * Returns: nothing.
 *
 * Errors:
 *   DuplicateQuoteError - If this exact signed quote was already recorded.
 */
export async function recordQuote(
  client: Pool | PoolClient,
  domain: { chainId: bigint; verifyingContract: Address },
  quote: Quote,
  signature: Signature,
): Promise<void> {
  const quoteDigest = hashQuote(domain, quote) as Bytes32;
  try {
    await client.query(
      `INSERT INTO quotes (
         quote_digest, order_id, attempt_number, settler_address,
         principal_usdc, fee_usdc, amount_inr_paise, expiry_seconds, nonce, signature
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        parseBytes32(quoteDigest),
        parseBytes32(quote.orderId),
        amountToDecimalString(quote.attempt),
        parseAddress(quote.settler),
        amountToDecimalString(quote.principalUsdc),
        amountToDecimalString(quote.feeUsdc),
        amountToDecimalString(quote.amountInrPaise),
        amountToDecimalString(quote.expiry),
        amountToDecimalString(quote.nonce),
        signature,
      ],
    );
  } catch (error) {
    if (isUniqueViolation(error, "quotes_pkey")) {
      throw new DuplicateQuoteError(quoteDigest);
    }
    throw error;
  }
}

/**
 * Reads the assigned economics for one order's attempt.
 *
 * Inputs:
 *   client - Client inside an open transaction, or the pool.
 *   orderId - Order the attempt belongs to.
 *   attemptNumber - Attempt assigned by assignQuote.
 *
 * Returns:
 *   The recorded quote, or null when none was ever assigned for this
 *   attempt (assignQuote was never relayed through recordQuote for it).
 *
 * Errors: None specific. A driver failure propagates unchanged.
 */
export async function readQuote(
  client: Pool | PoolClient,
  orderId: Bytes32,
  attemptNumber: bigint,
): Promise<QuoteRecord | null> {
  const result = await client.query<{
    order_id: string;
    attempt_number: string;
    settler_address: string;
    principal_usdc: string;
    fee_usdc: string;
    amount_inr_paise: string;
  }>(
    `SELECT order_id, attempt_number::text AS attempt_number, settler_address,
            principal_usdc::text AS principal_usdc, fee_usdc::text AS fee_usdc,
            amount_inr_paise::text AS amount_inr_paise
       FROM quotes
      WHERE order_id = $1 AND attempt_number = $2
      ORDER BY created_at DESC
      LIMIT 1`,
    [parseBytes32(orderId), amountToDecimalString(attemptNumber)],
  );
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    orderId: row.order_id as Bytes32,
    attemptNumber: BigInt(row.attempt_number),
    settlerAddress: row.settler_address as Address,
    principalUsdc: BigInt(row.principal_usdc),
    feeUsdc: BigInt(row.fee_usdc),
    amountInrPaise: BigInt(row.amount_inr_paise),
  };
}
