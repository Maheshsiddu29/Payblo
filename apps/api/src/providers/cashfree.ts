import { ProviderStatus } from "@payblo/shared";

/** Raised when Cashfree's sandbox could not be reached or answered oddly. Distinct from a validation error: this is an infrastructure failure, not the caller's to fix. */
export class ProviderError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ProviderError";
  }
}

/** Cashfree sandbox settings. Absent entirely unless every field is set. */
export type CashfreeConfig = {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
};

/** What this handler needs to start one transfer. */
export type TransferRequest = {
  /** Idempotency key for Cashfree's own retry handling. orderId:attempt is unique per attempt. */
  transferId: string;
  amountInrPaise: bigint;
  /** Normalized UPI VPA. Never logged by this module. */
  recipientVpa: string;
};

/** What Cashfree reports back once a transfer is resolved or still moving. */
export type TransferStatus = {
  status: typeof ProviderStatus.PENDING | typeof ProviderStatus.SUCCESS | typeof ProviderStatus.FINAL_FAILURE;
  /** Cashfree's own event/reference id for this status read. Hashed before it is ever bound on chain; never the recipient. */
  providerEventId: string;
};

/** The one dependency START_PAYOUT and RECONCILE_ATTEMPT take on a payout provider. */
export type CashfreeClient = {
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

  return {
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
      const body = await parseJsonOrThrow(response, "initiateTransfer");
      const providerEventId = stringField(body, "cf_transfer_id", "initiateTransfer");
      return { providerEventId };
    },

    async getTransferStatus(transferId: string): Promise<TransferStatus> {
      const response = await fetchImpl(
        `${config.baseUrl}/payout/transfers?transfer_id=${encodeURIComponent(transferId)}`,
        { method: "GET", headers },
      );
      const body = await parseJsonOrThrow(response, "getTransferStatus");
      const providerEventId = stringField(body, "cf_transfer_id", "getTransferStatus");
      const rawStatus = stringField(body, "status", "getTransferStatus");
      return { status: mapStatus(rawStatus), providerEventId };
    },
  };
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
 * Maps Cashfree's sandbox status strings onto the three outcomes a payout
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
function mapStatus(
  rawStatus: string,
): typeof ProviderStatus.PENDING | typeof ProviderStatus.SUCCESS | typeof ProviderStatus.FINAL_FAILURE {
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
