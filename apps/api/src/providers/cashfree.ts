import { createHmac, timingSafeEqual } from "node:crypto";
import { encodeAbiParameters, keccak256, toBytes } from "viem";
import { type Bytes32, ProviderStatus, hashProviderReference } from "@payblo/shared";

/** Raised when Cashfree's sandbox could not be reached or answered oddly. Distinct from a validation error: this is an infrastructure failure, not the caller's to fix. */
export class ProviderError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ProviderError";
  }
}

/** Cashfree sandbox settings. */
export type CashfreeConfig = {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
};

/** What this handler needs to start one transfer. */
export type TransferRequest = {
  /** Stable merchant transfer id from transferIdFor. The same order and attempt always produce the same id. */
  transferId: string;
  amountInrPaise: bigint;
  /** Normalized UPI VPA. Never logged by this module. */
  recipientVpa: string;
};

/** Statuses a status read can report. UNKNOWN means the provider has no record of the transfer, or cannot say yet. */
export type TransferStatusValue =
  | typeof ProviderStatus.PENDING
  | typeof ProviderStatus.UNKNOWN
  | typeof ProviderStatus.SUCCESS
  | typeof ProviderStatus.FINAL_FAILURE;

/** What Cashfree reports back once a transfer is resolved or still moving. */
export type TransferStatus = {
  status: TransferStatusValue;
  /** The provider's own id for this read. Evidence only; never the recipient. */
  providerEventId: string;
};

/** The one dependency START_PAYOUT and RECONCILE_ATTEMPT take on a payout provider. */
export type CashfreeClient = {
  /**
   * "cashfree" for the sandbox, "cashfree-simulator" for the in-process
   * stand-in. Recorded on every provider event and hashed into the provider
   * id, so simulated evidence can never be mistaken for sandbox evidence.
   */
  provider: "cashfree" | "cashfree-simulator";
  initiateTransfer(request: TransferRequest): Promise<{ providerEventId: string }>;
  getTransferStatus(transferId: string): Promise<TransferStatus>;
};

/**
 * The HTTP transport a CashfreeClient sends through. Narrowed from the
 * global fetch signature so a test can supply a fake one and nothing here
 * ever reaches the network under test.
 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{ status: number; json: () => Promise<unknown> }>;

/**
 * The merchant transfer id for one order's attempt.
 *
 * Deterministic, so a retry, a crash or a status query always names the
 * same transfer and can never create a second payout. Short and limited to
 * lowercase letters, digits and underscore, which fits Cashfree's
 * documented transfer_id limits.
 *
 * Inputs:
 *   orderId - Order the attempt belongs to.
 *   attempt - Attempt number.
 *
 * Returns:
 *   "pb_" followed by 32 hex characters.
 *
 * Errors: None.
 */
export function transferIdFor(orderId: Bytes32, attempt: bigint): string {
  const digest = keccak256(
    encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [orderId, attempt]),
  );
  return `pb_${digest.slice(2, 34)}`;
}

/**
 * The protocol provider id for a provider name: keccak256 of the name.
 *
 * Inputs:
 *   provider - CashfreeClient.provider.
 *
 * Returns:
 *   The 32-byte provider id hashProviderReference expects.
 *
 * Errors: None.
 */
export function providerIdOf(provider: CashfreeClient["provider"]): Bytes32 {
  return keccak256(toBytes(provider));
}

/**
 * The providerRefHash bound on chain for one transfer, per docs/PROTOCOL.md.
 *
 * Inputs:
 *   provider - CashfreeClient.provider.
 *   transferId - From transferIdFor.
 *
 * Returns:
 *   The hash markPaymentInitiated binds and the attestation carries.
 *
 * Errors:
 *   ProtocolError - If transferId is empty.
 */
export function providerRefHashFor(provider: CashfreeClient["provider"], transferId: string): Bytes32 {
  return hashProviderReference(providerIdOf(provider), transferId);
}

/**
 * Builds a CashfreeClient against the sandbox Payouts API.
 *
 * Modeled on Cashfree's documented Payouts v2 shape (transfer_id,
 * transfer_amount, transfer_currency, beneficiary_details, X-Client-Id /
 * X-Client-Secret headers). This has never been run against the real
 * sandbox: field and header names need checking against Cashfree's current
 * docs once real credentials exist. Isolated here so that correction is a
 * one-file change, never a handler change.
 *
 * Inputs:
 *   config - Sandbox base URL and client credentials. Never logged.
 *   fetchImpl - HTTP transport. Pass a fake one in tests.
 *
 * Returns:
 *   A client that calls the sandbox over fetchImpl.
 *
 * Errors: None building it. Its methods throw ProviderError.
 */
export function createCashfreeClient(config: CashfreeConfig, fetchImpl: FetchLike): CashfreeClient {
  const headers = {
    "Content-Type": "application/json",
    "X-Client-Id": config.clientId,
    "X-Client-Secret": config.clientSecret,
  };

  /**
   * Reads one transfer's status by its merchant transfer id.
   *
   * Inputs:
   *   transferId - From transferIdFor.
   *
   * Returns:
   *   The mapped status. A 404 is UNKNOWN: Cashfree has no record, which is
   *   not evidence that the payout failed.
   *
   * Errors:
   *   ProviderError - On any other non-2xx status or a malformed body.
   */
  async function getTransferStatus(transferId: string): Promise<TransferStatus> {
    const response = await fetchImpl(
      `${config.baseUrl}/payout/transfers?transfer_id=${encodeURIComponent(transferId)}`,
      { method: "GET", headers },
    );
    if (response.status === 404) {
      return { status: ProviderStatus.UNKNOWN, providerEventId: `${transferId}:not_found` };
    }
    const body = await parseJsonOrThrow(response, "getTransferStatus");
    const providerEventId = stringField(body, "cf_transfer_id", "getTransferStatus");
    const rawStatus = stringField(body, "status", "getTransferStatus");
    return { status: mapStatus(rawStatus), providerEventId };
  }

  return {
    provider: "cashfree",

    async initiateTransfer(request: TransferRequest): Promise<{ providerEventId: string }> {
      const response = await fetchImpl(`${config.baseUrl}/payout/transfers`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          transfer_id: request.transferId,
          transfer_amount: inrPaiseToRupeeString(request.amountInrPaise),
          transfer_currency: "INR",
          transfer_mode: "upi",
          beneficiary_details: { vpa: request.recipientVpa },
        }),
      });
      // A 409 means this transfer id was already submitted. The id is stable
      // per attempt, so that is our own earlier submission: read it back
      // rather than treat it as a failure or submit anything new.
      if (response.status === 409) {
        const existing = await getTransferStatus(request.transferId);
        return { providerEventId: existing.providerEventId };
      }
      const body = await parseJsonOrThrow(response, "initiateTransfer");
      const providerEventId = stringField(body, "cf_transfer_id", "initiateTransfer");
      return { providerEventId };
    },

    getTransferStatus,
  };
}

/**
 * Builds an in-process stand-in for Cashfree, for demos without sandbox
 * credentials.
 *
 * Everything it records is labeled "cashfree-simulator", and its provider
 * id differs from the sandbox's, so its evidence can never pass for a
 * sandbox receipt. No rupees or sandbox calls are involved. A transfer
 * reads PENDING on its first status check and resolves on the second: a
 * recipient whose identifier starts with "fail" resolves FINAL_FAILURE,
 * anything else SUCCESS. State is in memory: after a restart a transfer it
 * no longer knows reads UNKNOWN, and its order stays locked, exactly as an
 * unanswerable provider must leave it.
 *
 * Inputs: none.
 *
 * Returns:
 *   A CashfreeClient whose provider is "cashfree-simulator".
 *
 * Errors: None building it. initiateTransfer never fails;
 *   getTransferStatus never fails.
 */
export function createCashfreeSimulator(): CashfreeClient {
  const transfers = new Map<string, { fails: boolean; checks: number }>();

  return {
    provider: "cashfree-simulator",

    async initiateTransfer(request: TransferRequest): Promise<{ providerEventId: string }> {
      if (!transfers.has(request.transferId)) {
        transfers.set(request.transferId, {
          fails: request.recipientVpa.startsWith("fail"),
          checks: 0,
        });
      }
      return { providerEventId: `sim_${request.transferId}` };
    },

    async getTransferStatus(transferId: string): Promise<TransferStatus> {
      const transfer = transfers.get(transferId);
      if (transfer === undefined) {
        return { status: ProviderStatus.UNKNOWN, providerEventId: `sim_${transferId}:not_found` };
      }
      transfer.checks += 1;
      if (transfer.checks === 1) {
        return { status: ProviderStatus.PENDING, providerEventId: `sim_${transferId}:1` };
      }
      return {
        status: transfer.fails ? ProviderStatus.FINAL_FAILURE : ProviderStatus.SUCCESS,
        providerEventId: `sim_${transferId}:final`,
      };
    },
  };
}

/**
 * Checks a Cashfree webhook's signature over its exact raw body.
 *
 * Cashfree signs base64(HMAC-SHA256(timestamp + rawBody, clientSecret)) and
 * sends it in x-webhook-signature with the timestamp in
 * x-webhook-timestamp. This follows Cashfree's documented scheme and has not
 * been checked against a real sandbox callback yet. The comparison is
 * constant-time.
 *
 * Inputs:
 *   clientSecret - The sandbox client secret.
 *   rawBody - The request body exactly as received, before any parsing.
 *   timestamp - x-webhook-timestamp.
 *   signature - x-webhook-signature.
 *
 * Returns:
 *   True only when the signature matches.
 *
 * Errors: None.
 */
export function verifyCashfreeWebhook(
  clientSecret: string,
  rawBody: string,
  timestamp: string,
  signature: string,
): boolean {
  const expected = createHmac("sha256", clientSecret).update(timestamp + rawBody).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Maps a Cashfree status string onto a provider status, without throwing.
 * For a webhook's claimed status, which is recorded as evidence but never
 * acted on: anything unrecognized is UNKNOWN.
 *
 * Inputs:
 *   rawStatus - Cashfree's own status string.
 *
 * Returns:
 *   The matching status, or UNKNOWN.
 *
 * Errors: None.
 */
export function mapClaimedStatus(rawStatus: string): TransferStatusValue {
  try {
    return mapStatus(rawStatus);
  } catch {
    // An unrecognized claim is still recorded as evidence; it just carries
    // no meaning, and nothing acts on a webhook's claim anyway.
    return ProviderStatus.UNKNOWN;
  }
}

/**
 * Turns INR paise into the decimal rupee string Cashfree's API expects.
 *
 * Inputs:
 *   amountInrPaise - Whole paise. 100 paise is one rupee.
 *
 * Returns:
 *   A decimal string with exactly two fraction digits, e.g. "1234.56".
 *
 * Errors: None.
 */
function inrPaiseToRupeeString(amountInrPaise: bigint): string {
  const rupees = amountInrPaise / 100n;
  const paise = amountInrPaise % 100n;
  return `${rupees.toString()}.${paise.toString().padStart(2, "0")}`;
}

/**
 * Maps Cashfree's sandbox status strings onto the outcomes a payout
 * attempt can be in. Anything this adapter does not recognize is a
 * ProviderError, not a silent PENDING: an unrecognized status is exactly the
 * case where guessing could mean treating a real failure as still in
 * flight, or a real success as nothing having happened.
 *
 * Inputs:
 *   rawStatus - Cashfree's own status string.
 *
 * Returns:
 *   The matching ProviderStatus.
 *
 * Errors:
 *   ProviderError - If rawStatus is not one this adapter maps.
 */
function mapStatus(rawStatus: string): TransferStatusValue {
  switch (rawStatus) {
    case "RECEIVED":
    case "PENDING":
      return ProviderStatus.PENDING;
    case "SUCCESS":
      return ProviderStatus.SUCCESS;
    case "REJECTED":
    case "REVERSED":
    case "FAILED":
      return ProviderStatus.FINAL_FAILURE;
    default:
      throw new ProviderError(`Cashfree returned an unrecognized transfer status: ${rawStatus}`);
  }
}

/**
 * Reads a response body as JSON, treating a non-2xx status or a body that
 * is not an object as an infrastructure failure.
 *
 * Inputs:
 *   response - What fetchImpl returned.
 *   operation - Name of the call, for the error message only.
 *
 * Returns:
 *   The parsed body.
 *
 * Errors:
 *   ProviderError - If the status is not 2xx, or the body cannot be parsed
 *   as a JSON object.
 */
async function parseJsonOrThrow(
  response: { status: number; json: () => Promise<unknown> },
  operation: string,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new ProviderError(`Cashfree ${operation} returned a body that was not JSON`, error);
  }
  if (response.status < 200 || response.status >= 300) {
    throw new ProviderError(`Cashfree ${operation} failed with status ${response.status}`);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ProviderError(`Cashfree ${operation} returned a body that was not a JSON object`);
  }
  return body as Record<string, unknown>;
}

/**
 * Reads a required string field from a parsed Cashfree response.
 *
 * Inputs:
 *   body - Parsed JSON object.
 *   field - Field name to read.
 *   operation - Name of the call, for the error message only.
 *
 * Returns:
 *   The field's string value.
 *
 * Errors:
 *   ProviderError - If the field is missing or not a string.
 */
function stringField(body: Record<string, unknown>, field: string, operation: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new ProviderError(`Cashfree ${operation} response is missing "${field}"`);
  }
  return value;
}
