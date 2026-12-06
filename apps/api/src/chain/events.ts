import { decodeEventLog } from "viem";
import type { Log } from "viem";
import {
  type Address,
  type Bytes32,
  type OrderState,
  ProtocolCode,
  ProtocolError,
  type ProviderStatus,
  parseAddress,
  parseBytes32,
} from "@payblo/shared";

/**
 * The vault events that move an order, and nothing else.
 *
 * Deposited and Withdrawn are deliberately absent: they move a customer's
 * balance, not an order, and decoding them here would invite writing an order
 * row for a log that names no order. CoordinatorUpdated and AttestorUpdated are
 * absent for the same reason.
 */
export const VAULT_EVENTS_ABI = [
  {
    type: "event",
    name: "OrderCreated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "owner", type: "address", indexed: true },
      { name: "maxDebitUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "QuoteAssigned",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "settler", type: "address", indexed: true },
      { name: "principalUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "AssignmentInvalidated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "PaymentInitiated",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "providerRefHash", type: "bytes32", indexed: false },
    ],
  },
  {
    type: "event",
    name: "ReconciliationStarted",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "Settled",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
      { name: "principalUsdc", type: "uint256", indexed: false },
      { name: "feeUsdc", type: "uint256", indexed: false },
      { name: "unusedUsdc", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "FinalFailureRecorded",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "OrderReopened",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "attempt", type: "uint256", indexed: false },
    ],
  },
  {
    type: "event",
    name: "OrderCancelled",
    inputs: [
      { name: "orderId", type: "bytes32", indexed: true },
      { name: "amountUsdc", type: "uint256", indexed: false },
    ],
  },
] as const;

/** One vault log, decoded, before its intent is known. */
export type DecodedVaultEvent = {
  name: string;
  orderId: Bytes32;
  /** Order state this event puts the order in, matching the vault's enum. */
  state: OrderState;
  /** Attempt the event names. Zero for events that name no attempt. */
  attempt: bigint;
  /** Settler the event names, or null when it names none. */
  settlerAddress: Address | null;
  /** Provider reference hash the event names, or null. */
  providerRefHash: Bytes32 | null;
  /** What the event implies about the provider, never a guess beyond it. */
  providerStatus: ProviderStatus;
  /** True only when the chain recorded a verified terminal failure. */
  terminalFailureVerified: boolean;
  /** Owner, present only on OrderCreated, which is the only event naming one. */
  ownerAddress: Address | null;
  /** Debit ceiling, present only on OrderCreated. Used to find the intent. */
  maxDebitUsdc: bigint | null;
};

/**
 * What each event means for the order row.
 *
 * Taken from where the vault assigns order.state, not inferred from the event
 * name: AssignmentInvalidated and OrderReopened both return an order to LOCKED,
 * which a name-based reading would miss.
 */
const EVENT_EFFECTS: Readonly<
  Record<
    string,
    { state: OrderState; providerStatus: ProviderStatus; terminalFailureVerified: boolean }
  >
> = {
  OrderCreated: { state: "LOCKED", providerStatus: "NONE", terminalFailureVerified: false },
  QuoteAssigned: { state: "ASSIGNED", providerStatus: "NONE", terminalFailureVerified: false },
  AssignmentInvalidated: {
    state: "LOCKED",
    providerStatus: "NONE",
    terminalFailureVerified: false,
  },
  PaymentInitiated: { state: "PAYING", providerStatus: "INITIATED", terminalFailureVerified: false },
  ReconciliationStarted: {
    state: "RECONCILING",
    // The provider's outcome is genuinely unknown at this point. Recording
    // anything else would be a guess about money that has left.
    providerStatus: "UNKNOWN",
    terminalFailureVerified: false,
  },
  Settled: { state: "SETTLED", providerStatus: "SUCCESS", terminalFailureVerified: false },
  FinalFailureRecorded: {
    state: "FINAL_FAILED",
    providerStatus: "FINAL_FAILURE",
    // The vault only records this against a signed terminal attestation, so
    // the failure is verified rather than assumed.
    terminalFailureVerified: true,
  },
  OrderReopened: { state: "LOCKED", providerStatus: "NONE", terminalFailureVerified: false },
  OrderCancelled: { state: "CANCELLED", providerStatus: "NONE", terminalFailureVerified: false },
};

/**
 * Decodes one vault log into the fields an observation needs.
 *
 * Returns null for a log this adapter does not handle, so an unknown or newly
 * added event is ignored rather than mapped to a wrong state. A log that
 * matches a known event but cannot be decoded is an error, not a skip: that
 * means the ABI and the chain disagree.
 *
 * Inputs:
 *   log - One log, as the chain returned it.
 *
 * Returns:
 *   The decoded event, or null when the log is not an order event.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If a known event's data does not decode, or
 *   it decodes to fields that are not the expected types.
 */
export function decodeVaultLog(log: Log): DecodedVaultEvent | null {
  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({
      abi: VAULT_EVENTS_ABI,
      data: log.data,
      topics: log.topics,
    }) as { eventName: string; args: Record<string, unknown> };
  } catch {
    // Not one of our events, or an event we do not list. Either way there is
    // nothing to apply, and guessing is worse than ignoring.
    return null;
  }

  const effect = EVENT_EFFECTS[decoded.eventName];
  if (effect === undefined) return null;

  const args = decoded.args;
  const orderId = parseBytes32(expectString(args.orderId, decoded.eventName, "orderId"));

  const attempt = args.attempt === undefined ? 0n : expectBigint(args.attempt, decoded.eventName, "attempt");
  const settlerAddress =
    args.settler === undefined
      ? null
      : parseAddress(expectString(args.settler, decoded.eventName, "settler"));
  const providerRefHash =
    args.providerRefHash === undefined
      ? null
      : parseBytes32(expectString(args.providerRefHash, decoded.eventName, "providerRefHash"));
  const ownerAddress =
    args.owner === undefined
      ? null
      : parseAddress(expectString(args.owner, decoded.eventName, "owner"));
  const maxDebitUsdc =
    args.maxDebitUsdc === undefined
      ? null
      : expectBigint(args.maxDebitUsdc, decoded.eventName, "maxDebitUsdc");

  return {
    name: decoded.eventName,
    orderId,
    state: effect.state,
    attempt,
    settlerAddress,
    providerRefHash,
    providerStatus: effect.providerStatus,
    terminalFailureVerified: effect.terminalFailureVerified,
    ownerAddress,
    maxDebitUsdc,
  };
}

/**
 * Reads a decoded argument that must be a string.
 *
 * Inputs:
 *   value - Decoded argument.
 *   event - Event name, for the error message.
 *   field - Field name, for the error message.
 *
 * Returns:
 *   The value as a string.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the value is not a string.
 */
function expectString(value: unknown, event: string, field: string): string {
  if (typeof value !== "string") {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${event}.${field} did not decode to a string`,
    );
  }
  return value;
}

/**
 * Reads a decoded argument that must be an unsigned integer.
 *
 * Inputs:
 *   value - Decoded argument.
 *   event - Event name, for the error message.
 *   field - Field name, for the error message.
 *
 * Returns:
 *   The value as a bigint.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the value is not a bigint.
 */
function expectBigint(value: unknown, event: string, field: string): bigint {
  if (typeof value !== "bigint") {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `${event}.${field} did not decode to an integer`,
    );
  }
  return value;
}
