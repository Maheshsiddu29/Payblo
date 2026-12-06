import { encodeAbiParameters, keccak256, toBytes } from "viem";
import {
  amountFromDecimalString,
  assertPayoutAuthorized,
  assertUint256,
  UINT256_MAX,
} from "./amounts.ts";
import { ProtocolCode, ProtocolError } from "./errors.ts";

export const RECIPIENT_DOMAIN = "Payblo.Recipient.v1";
export const PROVIDER_REF_DOMAIN = "Payblo.ProviderRef.v1";
export const UTC_DAY_SECONDS = 86_400n;

export type Address = `0x${string}`;
export type Bytes32 = `0x${string}`;
export type Signature = `0x${string}`;

export const OrderState = {
  LOCKED: "LOCKED",
  ASSIGNED: "ASSIGNED",
  PAYING: "PAYING",
  RECONCILING: "RECONCILING",
  FINAL_FAILED: "FINAL_FAILED",
  SETTLED: "SETTLED",
  CANCELLED: "CANCELLED",
} as const;

export type OrderState = (typeof OrderState)[keyof typeof OrderState];

export const ProviderStatus = {
  NONE: "NONE",
  INITIATED: "INITIATED",
  PENDING: "PENDING",
  UNKNOWN: "UNKNOWN",
  SUCCESS: "SUCCESS",
  FINAL_FAILURE: "FINAL_FAILURE",
} as const;

export type ProviderStatus = (typeof ProviderStatus)[keyof typeof ProviderStatus];

export const RiskPreference = {
  CONSERVATIVE: "CONSERVATIVE",
  BALANCED: "BALANCED",
  AGGRESSIVE: "AGGRESSIVE",
} as const;

export type RiskPreference = (typeof RiskPreference)[keyof typeof RiskPreference];

export const AttestationStatus = {
  SUCCESS: "SUCCESS",
  FINAL_FAILURE: "FINAL_FAILURE",
} as const;

export type AttestationStatus = (typeof AttestationStatus)[keyof typeof AttestationStatus];

/** Solidity enum order. SUCCESS is 0 and FINAL_FAILURE is 1. */
export const ATTESTATION_STATUS_CODE: Record<AttestationStatus, number> = {
  SUCCESS: 0,
  FINAL_FAILURE: 1,
};

export const SettlerAvailability = {
  ACTIVE: "ACTIVE",
  INACTIVE: "INACTIVE",
} as const;

export type SettlerAvailability = (typeof SettlerAvailability)[keyof typeof SettlerAvailability];

export type PayoutIntent = {
  intentId: Bytes32;
  owner: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  maxDebitUsdc: bigint;
  maxFeeUsdc: bigint;
  minInrPaise: bigint;
  riskPreference: RiskPreference;
  deadline: bigint;
};

export type Quote = {
  orderId: Bytes32;
  attempt: bigint;
  settler: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
  expiry: bigint;
  nonce: bigint;
};

export type SignedQuote = {
  quote: Quote;
  signature: Signature;
};

export type PayoutAttestation = {
  orderId: Bytes32;
  attempt: bigint;
  settler: Address;
  recipientCommitment: Bytes32;
  settlementAsset: Address;
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
  providerRefHash: Bytes32;
  status: AttestationStatus;
  timestamp: bigint;
};

export type SettlementAttempt = {
  orderId: Bytes32;
  attempt: bigint;
  settler: Address;
  providerRef: Bytes32;
  providerStatus: ProviderStatus;
};

/** reportedFiatLiquidity is simulated demo paise, not a verified on-chain balance. */
export type SettlerState = {
  agentId: Bytes32;
  ensNamehash: Bytes32;
  account: Address;
  totalBond: bigint;
  reservedBond: bigint;
  availableBond: bigint;
  reportedFiatLiquidity: bigint;
  outstandingExposure: bigint;
  availability: SettlerAvailability;
};

export type ExecutionPolicy = {
  maxOrderAmount: bigint;
  maxDailySpend: bigint;
  maxFee: bigint;
  maxSlippageBps: bigint;
  allowedAssets: readonly Address[];
  allowedChains: readonly bigint[];
  expiry: bigint;
};

export type Order = {
  orderId: Bytes32;
  intent: PayoutIntent;
  state: OrderState;
  attempt: bigint;
  settler: Address | null;
  providerRef: Bytes32 | null;
  providerStatus: ProviderStatus;
  terminalFailureVerified: boolean;
};

export type AttestationActor = {
  isVerifier: boolean;
  isSettler: boolean;
};

export type FailureEvidence = {
  verifiedTerminal: boolean;
  timedOutOnly: boolean;
};

const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;

/**
 * Parses a 20-byte hex address and stores it in lowercase.
 *
 * Inputs:
 *   value - An 0x-prefixed address. Checksums are accepted and normalized.
 *
 * Returns:
 *   The address in lowercase hex.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the value is not 20 bytes of hex.
 */
export function parseAddress(value: string): Address {
  if (!ADDRESS_PATTERN.test(value)) {
    throw new ProtocolError(ProtocolCode.INVALID_ADDRESS, "Address must be 20 bytes of hex");
  }
  return value.toLowerCase() as Address;
}

/**
 * Parses a 32-byte hex value and stores it in lowercase.
 *
 * Inputs:
 *   value - An 0x-prefixed 32-byte hex string.
 *
 * Returns:
 *   The value in lowercase hex.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the value is not 32 bytes of hex.
 */
export function parseBytes32(value: string): Bytes32 {
  if (!BYTES32_PATTERN.test(value)) {
    throw new ProtocolError(ProtocolCode.INVALID_ADDRESS, "Value must be 32 bytes of hex");
  }
  return value.toLowerCase() as Bytes32;
}

/**
 * Checks that a signature is 65 bytes of hex.
 *
 * Inputs:
 *   signature - The settler's quote signature. The signer is not recovered here.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError SIGNATURE_SHAPE - If the signature is not 65 bytes.
 */
export function assertSignatureShape(signature: string): void {
  if (!SIGNATURE_PATTERN.test(signature)) {
    throw new ProtocolError(ProtocolCode.SIGNATURE_SHAPE, "Signature must be 65 bytes");
  }
}

/**
 * Normalizes a recipient identifier before it is committed.
 *
 * Inputs:
 *   recipient - Raw recipient identifier. This value stays off chain.
 *
 * Returns:
 *   Trimmed, NFC, lowercase text with no null bytes.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the identifier is empty after normalization.
 */
export function normalizeRecipient(recipient: string): string {
  const normalized = recipient.normalize("NFC").trim().toLowerCase();
  if (normalized.length === 0 || normalized.includes("\0")) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Recipient identifier is empty");
  }
  return normalized;
}

/**
 * Binds a recipient to an intent without putting the identifier on chain.
 *
 * Bound to intentId rather than an order id: the vault derives the order id from a
 * private nonce and returns it only once the order already exists, so no order id is
 * available yet when the customer has to supply this value. intentId is one-to-one with
 * the order SettlementVault.createAndLockOrder consumes it into, so the binding is still
 * unique.
 *
 * Inputs:
 *   intentId - Intent the commitment belongs to.
 *   recipient - Raw recipient identifier. It is normalized and then discarded.
 *   salt - 32 cryptographically random bytes. Zero is rejected. The salt stays off chain.
 *
 * Returns:
 *   keccak256 of the domain, intent id, recipient hash, and salt.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If intentId or salt is not 32 bytes.
 *   ProtocolError INVALID_POLICY - If the salt is zero or the recipient is empty.
 */
export function recipientCommitment(intentId: string, recipient: string, salt: string): Bytes32 {
  const parsedIntentId = parseBytes32(intentId);
  const parsedSalt = parseBytes32(salt);
  if (parsedSalt === `0x${"00".repeat(32)}`) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Recipient salt must be non-zero");
  }
  const normalized = normalizeRecipient(recipient);
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
      [
        keccak256(toBytes(RECIPIENT_DOMAIN)),
        parsedIntentId,
        keccak256(toBytes(normalized)),
        parsedSalt,
      ],
    ),
  );
}

/**
 * Hashes a provider transfer reference so the same text at two providers does not collide.
 *
 * Inputs:
 *   providerId - 32-byte provider identifier.
 *   providerReference - Provider's own transfer id. It is trimmed, not lowercased.
 *
 * Returns:
 *   keccak256 of the domain, provider id, and reference hash.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If providerId is not 32 bytes.
 *   ProtocolError INVALID_POLICY - If the reference is empty.
 */
export function hashProviderReference(providerId: string, providerReference: string): Bytes32 {
  const parsedProviderId = parseBytes32(providerId);
  const reference = providerReference.trim();
  if (reference.length === 0) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Provider reference is empty");
  }
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }],
      [keccak256(toBytes(PROVIDER_REF_DOMAIN)), parsedProviderId, keccak256(toBytes(reference))],
    ),
  );
}

/**
 * Returns the UTC midnight at or before a unix timestamp.
 *
 * Inputs:
 *   timestamp - Unix time in seconds.
 *
 * Returns:
 *   The start of that UTC day, in seconds. Daily spend uses this boundary.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If timestamp is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If timestamp exceeds uint256.
 */
export function utcDayStart(timestamp: bigint): bigint {
  assertUint256(timestamp, "timestamp");
  return (timestamp / UTC_DAY_SECONDS) * UTC_DAY_SECONDS;
}

/**
 * Checks that a proposed attempt is exactly the next attempt.
 *
 * Inputs:
 *   currentAttempt - The attempt already stored on the order. Zero means none yet.
 *   proposedAttempt - The attempt on the new quote.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError AMOUNT_OVERFLOW - If the current attempt cannot increase.
 *   ProtocolError ATTEMPT_NOT_INCREASING - If the proposal is not current plus one.
 */
export function assertNextAttempt(currentAttempt: bigint, proposedAttempt: bigint): void {
  assertUint256(currentAttempt, "attempt");
  assertUint256(proposedAttempt, "attempt");
  if (currentAttempt === UINT256_MAX) {
    throw new ProtocolError(ProtocolCode.AMOUNT_OVERFLOW, "Attempt cannot increase");
  }
  if (proposedAttempt !== currentAttempt + 1n) {
    throw new ProtocolError(
      ProtocolCode.ATTEMPT_NOT_INCREASING,
      "Each assignment must use the next attempt",
    );
  }
}

/**
 * Rejects a provider reference that was already used.
 *
 * Inputs:
 *   providerRef - Unique 32-byte reference for this transfer attempt.
 *   usedRefs - References already accepted for any attempt.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If providerRef is not 32 bytes.
 *   ProtocolError DUPLICATE_PROVIDER_REF - If the reference was already used.
 */
export function assertNewProviderRef(providerRef: string, usedRefs: readonly string[]): void {
  const normalized = parseBytes32(providerRef);
  const seen = usedRefs.some((ref) => parseBytes32(ref) === normalized);
  if (seen) {
    throw new ProtocolError(
      ProtocolCode.DUPLICATE_PROVIDER_REF,
      "Provider reference was already used",
    );
  }
}

/**
 * Checks intent amounts and addresses. It does not accept a raw recipient id.
 *
 * Inputs:
 *   intent - Customer authorization. recipientCommitment is a random 32-byte
 *   commitment bound to the order, not a hash of a UPI id.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If an address or id has the wrong width.
 *   ProtocolError BUDGET_EXCEEDED - If the maximum debit is not positive.
 *   ProtocolError AMOUNT_NEGATIVE - If a minimum or deadline is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount exceeds uint256.
 */
export function assertPayoutIntent(intent: PayoutIntent): void {
  parseBytes32(intent.intentId);
  parseAddress(intent.owner);
  parseBytes32(intent.recipientCommitment);
  parseAddress(intent.settlementAsset);
  if (intent.maxDebitUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Maximum debit must be positive");
  }
  assertUint256(intent.maxDebitUsdc, "maxDebitUsdc");
  assertUint256(intent.maxFeeUsdc, "maxFeeUsdc");
  assertUint256(intent.minInrPaise, "minInrPaise");
  if (intent.minInrPaise <= 0n) {
    throw new ProtocolError(ProtocolCode.BELOW_MINIMUM, "Minimum INR amount must be positive");
  }
  assertUint256(intent.deadline, "deadline");
  if (intent.deadline <= 0n) {
    throw new ProtocolError(ProtocolCode.QUOTE_EXPIRED, "Intent deadline must be positive");
  }
}

/**
 * Creates an order with funds already authorized and no settler assigned.
 *
 * Inputs:
 *   orderId - Unique order id.
 *   intent - Validated customer authorization.
 *
 * Returns:
 *   An order in LOCKED with attempt 0.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If orderId or an intent address is invalid.
 *   ProtocolError BUDGET_EXCEEDED - If the intent ceilings are not positive.
 *   ProtocolError BELOW_MINIMUM - If the minimum INR amount is not positive.
 */
export function createLockedOrder(orderId: string, intent: PayoutIntent): Order {
  assertPayoutIntent(intent);
  return {
    orderId: parseBytes32(orderId),
    intent,
    state: OrderState.LOCKED,
    attempt: 0n,
    settler: null,
    providerRef: null,
    providerStatus: ProviderStatus.NONE,
    terminalFailureVerified: false,
  };
}

/**
 * Blocks a new attempt while funds are in flight or the order is finished.
 *
 * Inputs:
 *   order - Current order.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError TERMINAL_ORDER - If the order is settled or cancelled.
 *   ProtocolError STATUS_UNKNOWN - If payment is initiated, pending, or unknown.
 */
export function assertRerouteAllowed(order: Order): void {
  if (order.state === OrderState.SETTLED || order.state === OrderState.CANCELLED) {
    throw new ProtocolError(ProtocolCode.TERMINAL_ORDER, `${order.state} is terminal`);
  }
  if (
    order.state === OrderState.PAYING ||
    order.state === OrderState.RECONCILING ||
    order.providerStatus === ProviderStatus.INITIATED ||
    order.providerStatus === ProviderStatus.PENDING ||
    order.providerStatus === ProviderStatus.UNKNOWN
  ) {
    throw new ProtocolError(
      ProtocolCode.STATUS_UNKNOWN,
      "Locked funds stay in place until failure is verified",
    );
  }
}

/**
 * Assigns the next quote to a locked order.
 *
 * Inputs:
 *   order - Order in LOCKED.
 *   signed - Quote and a 65-byte signature. The signer is not recovered.
 *   now - Current unix time in seconds.
 *
 * Returns:
 *   The order in ASSIGNED with the quote attempt and settler.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the order is not locked.
 *   ProtocolError STATUS_UNKNOWN - If a previous payment is still unresolved.
 *   ProtocolError TERMINAL_ORDER - If the order is settled or cancelled.
 *   ProtocolError SIGNATURE_SHAPE - If the signature is not 65 bytes.
 *   ProtocolError QUOTE_MISMATCH - If the quote does not bind the same order,
 *   recipient commitment, or settlement asset.
 *   ProtocolError ATTEMPT_NOT_INCREASING - If the attempt is not the next one.
 *   ProtocolError QUOTE_EXPIRED - If the quote is expired or outlives the intent.
 *   ProtocolError BUDGET_EXCEEDED - If principal plus fee is above the intent.
 *   ProtocolError FEE_EXCEEDED - If the fee is above the intent.
 *   ProtocolError BELOW_MINIMUM - If INR paise are below the intent minimum.
 */
export function assignOrder(order: Order, signed: SignedQuote, now: bigint): Order {
  assertRerouteAllowed(order);
  if (order.state !== OrderState.LOCKED) {
    throw new ProtocolError(ProtocolCode.INVALID_TRANSITION, "Only a locked order can be assigned");
  }
  assertSignatureShape(signed.signature);
  assertUint256(now, "now");
  const quote = signed.quote;
  if (parseBytes32(quote.orderId) !== order.orderId) {
    throw new ProtocolError(ProtocolCode.QUOTE_MISMATCH, "Quote is for a different order");
  }
  assertNextAttempt(order.attempt, quote.attempt);
  if (parseBytes32(quote.recipientCommitment) !== order.intent.recipientCommitment) {
    throw new ProtocolError(ProtocolCode.QUOTE_MISMATCH, "Recipient commitment does not match");
  }
  if (parseAddress(quote.settlementAsset) !== parseAddress(order.intent.settlementAsset)) {
    throw new ProtocolError(ProtocolCode.QUOTE_MISMATCH, "Settlement asset does not match");
  }
  parseAddress(quote.settler);
  assertPayoutAuthorized({
    principalUsdc: quote.principalUsdc,
    feeUsdc: quote.feeUsdc,
    amountInrPaise: quote.amountInrPaise,
    maxDebitUsdc: order.intent.maxDebitUsdc,
    maxFeeUsdc: order.intent.maxFeeUsdc,
    minInrPaise: order.intent.minInrPaise,
  });
  assertUint256(quote.expiry, "expiry");
  assertUint256(quote.nonce, "nonce");
  if (quote.expiry <= 0n || now > quote.expiry || quote.expiry > order.intent.deadline) {
    throw new ProtocolError(ProtocolCode.QUOTE_EXPIRED, "Quote expiry is outside the intent window");
  }
  return {
    ...order,
    state: OrderState.ASSIGNED,
    attempt: quote.attempt,
    settler: parseAddress(quote.settler),
    providerRef: null,
    providerStatus: ProviderStatus.NONE,
    terminalFailureVerified: false,
  };
}

/**
 * Returns an assigned order to LOCKED when payment cannot be started.
 *
 * Inputs:
 *   order - Order in ASSIGNED.
 *   initiationPrevented - True only when the caller has proof that no transfer started.
 *
 * Returns:
 *   The order in LOCKED. The used attempt is kept so it cannot be reused.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the order is not assigned, payment already
 *   started, or initiationPrevented is false.
 */
export function invalidateAssignment(order: Order, initiationPrevented: boolean): Order {
  assertOpen(order);
  if (order.state !== OrderState.ASSIGNED || order.providerStatus !== ProviderStatus.NONE) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Only an assignment that has not started payment can be invalidated",
    );
  }
  if (!initiationPrevented) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Assignment can be cleared only when initiation is prevented",
    );
  }
  return {
    ...order,
    state: OrderState.LOCKED,
    settler: null,
  };
}

/**
 * Marks that the settler started the off-chain transfer.
 *
 * Inputs:
 *   order - Order in ASSIGNED.
 *   providerRef - Unique 32-byte transfer reference.
 *   usedRefs - References already used by any attempt.
 *
 * Returns:
 *   The order in PAYING with that provider reference.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the order is not assigned.
 *   ProtocolError DUPLICATE_PROVIDER_REF - If the reference was already used.
 *   ProtocolError INVALID_ADDRESS - If the reference is not 32 bytes.
 */
export function markPaymentInitiated(
  order: Order,
  providerRef: string,
  usedRefs: readonly string[],
): Order {
  assertOpen(order);
  if (order.state !== OrderState.ASSIGNED) {
    throw new ProtocolError(ProtocolCode.INVALID_TRANSITION, "Payment can start only from ASSIGNED");
  }
  assertNewProviderRef(providerRef, usedRefs);
  return {
    ...order,
    state: OrderState.PAYING,
    providerRef: parseBytes32(providerRef),
    providerStatus: ProviderStatus.INITIATED,
  };
}

/**
 * Moves a paying order into reconciliation without treating the result as final.
 *
 * Inputs:
 *   order - Order in PAYING.
 *   status - PENDING or UNKNOWN.
 *
 * Returns:
 *   The order in RECONCILING. Attempt, lock, and exposure are not released here.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the order is not paying.
 *   ProtocolError STATUS_UNKNOWN - If status is not pending or unknown.
 */
export function enterReconciliation(order: Order, status: "PENDING" | "UNKNOWN"): Order {
  assertOpen(order);
  if (order.state !== OrderState.PAYING) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Reconciliation starts from PAYING",
    );
  }
  if (status !== "PENDING" && status !== "UNKNOWN") {
    throw new ProtocolError(
      ProtocolCode.STATUS_UNKNOWN,
      "Reconciliation accepts only pending or unknown status",
    );
  }
  return {
    ...order,
    state: OrderState.RECONCILING,
    providerStatus: status,
  };
}

/**
 * Settles an order from a verifier attestation of success.
 *
 * Inputs:
 *   order - Order in PAYING or RECONCILING.
 *   actor - The caller. The settler cannot attest its own success.
 *
 * Returns:
 *   The order in SETTLED.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the actor is not an independent verifier.
 *   ProtocolError INVALID_TRANSITION - If the order is not paying or reconciling.
 *   ProtocolError TERMINAL_ORDER - If the order is already settled or cancelled.
 */
export function settleOrder(order: Order, actor: AttestationActor): Order {
  assertOpen(order);
  assertIndependentVerifier(actor);
  if (order.state !== OrderState.PAYING && order.state !== OrderState.RECONCILING) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Only a paying or reconciling order can settle",
    );
  }
  return {
    ...order,
    state: OrderState.SETTLED,
    providerStatus: ProviderStatus.SUCCESS,
    terminalFailureVerified: false,
  };
}

/**
 * Records a verified terminal non-payment.
 *
 * Inputs:
 *   order - Order in PAYING or RECONCILING.
 *   evidence - Verified terminal failure. A timeout by itself is not evidence.
 *   actor - The caller. The settler cannot attest its own failure.
 *
 * Returns:
 *   The order in FINAL_FAILED with terminal failure marked verified.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the actor is not an independent verifier.
 *   ProtocolError TIMEOUT_NOT_FAILURE - If the evidence is only a timeout or is unverified.
 *   ProtocolError INVALID_TRANSITION - If the order is not paying or reconciling.
 */
export function recordTerminalFailure(
  order: Order,
  evidence: FailureEvidence,
  actor: AttestationActor,
): Order {
  assertOpen(order);
  assertIndependentVerifier(actor);
  if (order.state !== OrderState.PAYING && order.state !== OrderState.RECONCILING) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Terminal failure applies only while payment is open",
    );
  }
  if (evidence.timedOutOnly || !evidence.verifiedTerminal) {
    throw new ProtocolError(
      ProtocolCode.TIMEOUT_NOT_FAILURE,
      "A timeout or unverified status is not terminal failure",
    );
  }
  return {
    ...order,
    state: OrderState.FINAL_FAILED,
    providerStatus: ProviderStatus.FINAL_FAILURE,
    terminalFailureVerified: true,
  };
}

/**
 * Reopens a verified failure so a later attempt can be assigned.
 *
 * Inputs:
 *   order - Order in FINAL_FAILED with verified evidence.
 *
 * Returns:
 *   The order in LOCKED. The attempt number is unchanged.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the order is not in FINAL_FAILED.
 *   ProtocolError TIMEOUT_NOT_FAILURE - If the failure was not verified.
 */
export function reopenAfterTerminalFailure(order: Order): Order {
  if (order.state !== OrderState.FINAL_FAILED) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Only a verified final failure can be reopened",
    );
  }
  if (!order.terminalFailureVerified) {
    throw new ProtocolError(
      ProtocolCode.TIMEOUT_NOT_FAILURE,
      "Another attempt requires verified terminal non-payment",
    );
  }
  return {
    ...order,
    state: OrderState.LOCKED,
    settler: null,
    providerRef: null,
    providerStatus: ProviderStatus.NONE,
    terminalFailureVerified: false,
  };
}

/**
 * Cancels an order that has not started payment, or that has a verified failure.
 *
 * Inputs:
 *   order - Order in LOCKED or FINAL_FAILED.
 *
 * Returns:
 *   The order in CANCELLED.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If payment is in flight or the order is assigned.
 *   ProtocolError TERMINAL_ORDER - If the order is already settled or cancelled.
 */
export function cancelOrder(order: Order): Order {
  if (order.state === OrderState.SETTLED || order.state === OrderState.CANCELLED) {
    throw new ProtocolError(ProtocolCode.TERMINAL_ORDER, `${order.state} is terminal`);
  }
  if (order.state !== OrderState.LOCKED && order.state !== OrderState.FINAL_FAILED) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "Cancel is allowed from LOCKED or FINAL_FAILED only",
    );
  }
  return {
    ...order,
    state: OrderState.CANCELLED,
    settler: null,
  };
}

/**
 * Builds the attempt record stored for a transfer that has a provider reference.
 *
 * Inputs:
 *   order - Order whose payment has been given a provider reference.
 *
 * Returns:
 *   The attempt id, settler, reference, and provider status.
 *
 * Errors:
 *   ProtocolError INVALID_TRANSITION - If the settler or provider reference is missing.
 */
export function settlementAttemptFromOrder(order: Order): SettlementAttempt {
  if (order.settler === null || order.providerRef === null) {
    throw new ProtocolError(
      ProtocolCode.INVALID_TRANSITION,
      "An attempt requires a settler and a provider reference",
    );
  }
  return {
    orderId: order.orderId,
    attempt: order.attempt,
    settler: order.settler,
    providerRef: order.providerRef,
    providerStatus: order.providerStatus,
  };
}

/**
 * Checks that bond identity fields are consistent. Fiat liquidity is not treated as bond.
 *
 * Inputs:
 *   state - Settler record. reportedFiatLiquidity is simulated paise.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_ADDRESS - If the account or agent id has the wrong width.
 *   ProtocolError INVALID_POLICY - If the ENS name or availability is unusable.
 *   ProtocolError BOND_EXCEEDED - If available bond is not total minus reserved.
 *   ProtocolError AMOUNT_NEGATIVE - If a balance is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If a balance exceeds uint256.
 */
export function assertSettlerState(state: SettlerState): void {
  parseBytes32(state.agentId);
  const namehash = parseBytes32(state.ensNamehash);
  if (namehash === `0x${"00".repeat(32)}`) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "ENS namehash must be non-zero");
  }
  parseAddress(state.account);
  assertUint256(state.totalBond, "totalBond");
  assertUint256(state.reservedBond, "reservedBond");
  assertUint256(state.availableBond, "availableBond");
  assertUint256(state.reportedFiatLiquidity, "reportedFiatLiquidity");
  assertUint256(state.outstandingExposure, "outstandingExposure");
  if (state.reservedBond > state.totalBond || state.availableBond !== state.totalBond - state.reservedBond) {
    throw new ProtocolError(
      ProtocolCode.BOND_EXCEEDED,
      "Available bond must equal total bond minus reserved bond",
    );
  }
  if (
    state.availability !== SettlerAvailability.ACTIVE &&
    state.availability !== SettlerAvailability.INACTIVE
  ) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Settler availability is not recognized");
  }
}

export type PolicyUse = {
  orderAmountUsdc: bigint;
  feeUsdc: bigint;
  spentTodayUsdc: bigint;
  asset: Address;
  chainId: bigint;
  now: bigint;
};

/**
 * Checks an order against an execution policy. Slippage needs a reference rate
 * that this function does not invent; it only rejects a basis-point limit above 100 percent.
 *
 * Inputs:
 *   policy - Customer execution limits. Amounts are native token units.
 *   use - The order being checked, the asset, the chain, and the amount already spent.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the slippage limit is above 10_000 bps, the
 *   asset or chain is not allowed, or the policy is expired.
 *   ProtocolError BUDGET_EXCEEDED - If the order, fee, or daily total is above its cap.
 *   ProtocolError AMOUNT_NEGATIVE - If an amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If a sum exceeds uint256.
 */
export function assertExecutionPolicy(policy: ExecutionPolicy, use: PolicyUse): void {
  assertUint256(policy.maxOrderAmount, "maxOrderAmount");
  assertUint256(policy.maxDailySpend, "maxDailySpend");
  assertUint256(policy.maxFee, "maxFee");
  assertUint256(policy.maxSlippageBps, "maxSlippageBps");
  assertUint256(policy.expiry, "expiry");
  assertUint256(use.orderAmountUsdc, "orderAmountUsdc");
  assertUint256(use.feeUsdc, "feeUsdc");
  assertUint256(use.spentTodayUsdc, "spentTodayUsdc");
  assertUint256(use.chainId, "chainId");
  assertUint256(use.now, "now");
  if (policy.maxSlippageBps > 10_000n) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Slippage limit is above 100 percent");
  }
  if (use.now > policy.expiry) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Execution policy is expired");
  }
  if (use.orderAmountUsdc <= 0n || use.orderAmountUsdc > policy.maxOrderAmount) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Order amount is outside the policy");
  }
  if (use.feeUsdc > policy.maxFee) {
    throw new ProtocolError(ProtocolCode.FEE_EXCEEDED, "Fee is above the policy");
  }
  const spent = use.spentTodayUsdc + use.orderAmountUsdc;
  if (spent > UINT256_MAX || spent > policy.maxDailySpend) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Daily spend would exceed the policy");
  }
  const asset = parseAddress(use.asset);
  const assetAllowed = policy.allowedAssets.some((item) => parseAddress(item) === asset);
  if (!assetAllowed) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Settlement asset is not allowed");
  }
  if (!policy.allowedChains.some((chainId) => chainId === use.chainId)) {
    throw new ProtocolError(ProtocolCode.INVALID_POLICY, "Chain is not allowed");
  }
}

type QuoteJson = {
  orderId: string;
  attempt: string;
  settler: string;
  recipientCommitment: string;
  settlementAsset: string;
  principalUsdc: string;
  feeUsdc: string;
  amountInrPaise: string;
  expiry: string;
  nonce: string;
};

type AttestationJson = {
  orderId: string;
  attempt: string;
  settler: string;
  recipientCommitment: string;
  settlementAsset: string;
  principalUsdc: string;
  feeUsdc: string;
  amountInrPaise: string;
  providerRefHash: string;
  status: string;
  timestamp: string;
};

/**
 * Serializes a quote with amounts as decimal strings.
 *
 * Inputs:
 *   quote - Quote whose amounts fit in uint256.
 *
 * Returns:
 *   JSON-ready fields. Amounts have no decimals or quotes inside the string.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If an amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount exceeds uint256.
 */
export function quoteToJson(quote: Quote): QuoteJson {
  return {
    orderId: quote.orderId,
    attempt: amountString(quote.attempt, "attempt"),
    settler: quote.settler,
    recipientCommitment: quote.recipientCommitment,
    settlementAsset: quote.settlementAsset,
    principalUsdc: amountString(quote.principalUsdc, "principalUsdc"),
    feeUsdc: amountString(quote.feeUsdc, "feeUsdc"),
    amountInrPaise: amountString(quote.amountInrPaise, "amountInrPaise"),
    expiry: amountString(quote.expiry, "expiry"),
    nonce: amountString(quote.nonce, "nonce"),
  };
}

/**
 * Parses a quote whose amounts are decimal strings.
 *
 * Inputs:
 *   value - JSON fields. Amount strings must be canonical decimals.
 *
 * Returns:
 *   A quote with bigint amounts and lowercase addresses.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If an amount string is not canonical.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount exceeds uint256.
 *   ProtocolError INVALID_ADDRESS - If an address or hash has the wrong width.
 */
export function quoteFromJson(value: QuoteJson): Quote {
  return {
    orderId: parseBytes32(value.orderId),
    attempt: amountFrom(value.attempt),
    settler: parseAddress(value.settler),
    recipientCommitment: parseBytes32(value.recipientCommitment),
    settlementAsset: parseAddress(value.settlementAsset),
    principalUsdc: amountFrom(value.principalUsdc),
    feeUsdc: amountFrom(value.feeUsdc),
    amountInrPaise: amountFrom(value.amountInrPaise),
    expiry: amountFrom(value.expiry),
    nonce: amountFrom(value.nonce),
  };
}

/**
 * Serializes an attestation with amounts as decimal strings.
 *
 * Inputs:
 *   attestation - Attestation whose amounts fit in uint256.
 *
 * Returns:
 *   JSON-ready fields. Status remains SUCCESS or FINAL_FAILURE.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If an amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If an amount exceeds uint256.
 */
export function attestationToJson(attestation: PayoutAttestation): AttestationJson {
  return {
    orderId: attestation.orderId,
    attempt: amountString(attestation.attempt, "attempt"),
    settler: attestation.settler,
    recipientCommitment: attestation.recipientCommitment,
    settlementAsset: attestation.settlementAsset,
    principalUsdc: amountString(attestation.principalUsdc, "principalUsdc"),
    feeUsdc: amountString(attestation.feeUsdc, "feeUsdc"),
    amountInrPaise: amountString(attestation.amountInrPaise, "amountInrPaise"),
    providerRefHash: attestation.providerRefHash,
    status: attestation.status,
    timestamp: amountString(attestation.timestamp, "timestamp"),
  };
}

/**
 * Parses an attestation whose amounts are decimal strings.
 *
 * Inputs:
 *   value - JSON fields. status must be SUCCESS or FINAL_FAILURE.
 *
 * Returns:
 *   An attestation with bigint amounts.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If an amount string is not canonical.
 *   ProtocolError INVALID_ADDRESS - If an address or hash has the wrong width.
 *   ProtocolError INVALID_POLICY - If status is not a terminal attestation outcome.
 */
export function attestationFromJson(value: AttestationJson): PayoutAttestation {
  if (value.status !== AttestationStatus.SUCCESS && value.status !== AttestationStatus.FINAL_FAILURE) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      "Attestation status must be SUCCESS or FINAL_FAILURE",
    );
  }
  return {
    orderId: parseBytes32(value.orderId),
    attempt: amountFrom(value.attempt),
    settler: parseAddress(value.settler),
    recipientCommitment: parseBytes32(value.recipientCommitment),
    settlementAsset: parseAddress(value.settlementAsset),
    principalUsdc: amountFrom(value.principalUsdc),
    feeUsdc: amountFrom(value.feeUsdc),
    amountInrPaise: amountFrom(value.amountInrPaise),
    providerRefHash: parseBytes32(value.providerRefHash),
    status: value.status,
    timestamp: amountFrom(value.timestamp),
  };
}

/**
 * Rejects a settled or cancelled order.
 *
 * Inputs:
 *   order - Order being changed.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError TERMINAL_ORDER - If the order is settled or cancelled.
 */
function assertOpen(order: Order): void {
  if (order.state === OrderState.SETTLED || order.state === OrderState.CANCELLED) {
    throw new ProtocolError(ProtocolCode.TERMINAL_ORDER, `${order.state} is terminal`);
  }
}

/**
 * Rejects an attestation that is not from a verifier other than the settler.
 *
 * Inputs:
 *   actor - Whether the caller is the authorized verifier and whether it is the settler.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError UNAUTHORIZED_ATTESTATION - If the caller is not an independent verifier.
 */
function assertIndependentVerifier(actor: AttestationActor): void {
  if (!actor.isVerifier || actor.isSettler) {
    throw new ProtocolError(
      ProtocolCode.UNAUTHORIZED_ATTESTATION,
      "Only a verifier who is not the settler can attest a payout",
    );
  }
}

/**
 * Converts one uint256 field to a decimal string.
 *
 * Inputs:
 *   amount - Field value.
 *   label - Field name used when the value is out of range.
 *
 * Returns:
 *   The canonical decimal string.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amount exceeds uint256.
 */
function amountString(amount: bigint, label: string): string {
  assertUint256(amount, label);
  return amount.toString(10);
}

/**
 * Parses one JSON amount field.
 *
 * Inputs:
 *   value - Canonical decimal string.
 *
 * Returns:
 *   The bigint amount.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If the string is not canonical.
 *   ProtocolError AMOUNT_OVERFLOW - If the value exceeds uint256.
 */
function amountFrom(value: string): bigint {
  return amountFromDecimalString(value);
}
