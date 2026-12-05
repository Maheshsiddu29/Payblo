import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AttestationStatus,
  OrderState,
  ProtocolCode,
  ProtocolError,
  ProviderStatus,
  SelectionMode,
  SettlerAvailability,
  assertAdvisoryDecision,
  assertExecutionPolicy,
  assertRerouteAllowed,
  assertSettlerState,
  assignOrder,
  attestationFromJson,
  cancelOrder,
  createLockedOrder,
  enterReconciliation,
  hashProviderReference,
  invalidateAssignment,
  markPaymentInitiated,
  normalizeRecipient,
  recipientCommitment,
  recordTerminalFailure,
  reopenAfterTerminalFailure,
  settleOrder,
  utcDayStart,
  type Address,
  type AgentDecision,
  type AttestationActor,
  type Bytes32,
  type PayoutIntent,
  type Signature,
  type SignedQuote,
} from "../src/index.ts";

const ORDER_ID = `0x${"11".repeat(32)}` as Bytes32;
const OWNER = `0x${"aa".repeat(20)}` as Address;
const ASSET = `0x${"44".repeat(20)}` as Address;
const COMMITMENT = `0x${"33".repeat(32)}` as Bytes32;
const SETTLER = `0x${"22".repeat(20)}` as Address;
const PROVIDER_REF = `0x${"55".repeat(32)}` as Bytes32;
const OTHER_REF = `0x${"66".repeat(32)}` as Bytes32;
const SIGNATURE = `0x${"ab".repeat(65)}` as Signature;
const NOW = 1_700_000_000n;
const DEADLINE = 1_800_000_000n;

const verifier: AttestationActor = { isVerifier: true, isSettler: false };

/**
 * Asserts that a call throws ProtocolError with the expected code.
 *
 * Inputs:
 *   run - Call expected to throw.
 *   code - Rejection code.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the call does not throw that code.
 */
function expectCode(run: () => void, code: ProtocolCode): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ProtocolError);
    assert.equal(error.code, code);
    return true;
  });
}

/**
 * Builds a synthetic intent. The commitment is random test data, not a UPI hash.
 *
 * Inputs: none.
 *
 * Returns:
 *   A locked-order intent with positive ceilings.
 *
 * Errors: None.
 */
function intent(): PayoutIntent {
  return {
    intentId: `0x${"01".repeat(32)}`,
    owner: OWNER,
    recipientCommitment: COMMITMENT,
    settlementAsset: ASSET,
    maxDebitUsdc: 1_100_000n,
    maxFeeUsdc: 50_000n,
    minInrPaise: 8_000_000n,
    riskPreference: "BALANCED",
    deadline: DEADLINE,
  };
}

/**
 * Builds a signed quote for an attempt. The signature is not a real signature.
 *
 * Inputs:
 *   attempt - Attempt id to place on the quote.
 *   orderId - Order the quote is for. Defaults to the sample order.
 *
 * Returns:
 *   A quote inside the sample intent, plus a 65-byte dummy signature.
 *
 * Errors: None.
 */
function signedQuote(attempt: bigint, orderId: Bytes32 = ORDER_ID): SignedQuote {
  return {
    quote: {
      orderId,
      attempt,
      settler: SETTLER,
      recipientCommitment: COMMITMENT,
      settlementAsset: ASSET,
      principalUsdc: 1_000_000n,
      feeUsdc: 25_000n,
      amountInrPaise: 8_350_000n,
      expiry: DEADLINE,
      nonce: attempt,
    },
    signature: SIGNATURE,
  };
}

/**
 * Confirms the allowed path from lock through settlement, and rejects a second settlement.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a valid move is rejected or a settled order can settle again.
 */
function settlesOnceFromPaying(): void {
  const locked = createLockedOrder(ORDER_ID, intent());
  assert.equal(locked.state, OrderState.LOCKED);
  assert.equal(locked.attempt, 0n);
  const assigned = assignOrder(locked, signedQuote(1n), NOW);
  const paying = markPaymentInitiated(assigned, PROVIDER_REF, []);
  const settled = settleOrder(paying, verifier);
  assert.equal(settled.state, OrderState.SETTLED);
  assert.equal(settled.providerStatus, ProviderStatus.SUCCESS);
  expectCode(() => settleOrder(settled, verifier), ProtocolCode.TERMINAL_ORDER);
  expectCode(() => assignOrder(settled, signedQuote(2n), NOW), ProtocolCode.TERMINAL_ORDER);
}

/**
 * Confirms reconciliation can still settle, and unknown status cannot be rerouted.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an unknown payment can be cancelled, failed by timeout, or reassigned.
 */
function unknownStatusBlocksReroute(): void {
  const paying = markPaymentInitiated(
    assignOrder(createLockedOrder(ORDER_ID, intent()), signedQuote(1n), NOW),
    PROVIDER_REF,
    [],
  );
  const reconciling = enterReconciliation(paying, "UNKNOWN");
  assert.equal(reconciling.state, OrderState.RECONCILING);
  expectCode(() => assertRerouteAllowed(reconciling), ProtocolCode.STATUS_UNKNOWN);
  expectCode(() => cancelOrder(reconciling), ProtocolCode.INVALID_TRANSITION);
  expectCode(
    () => recordTerminalFailure(reconciling, { verifiedTerminal: false, timedOutOnly: true }, verifier),
    ProtocolCode.TIMEOUT_NOT_FAILURE,
  );
  expectCode(() => assignOrder(reconciling, signedQuote(2n), NOW), ProtocolCode.STATUS_UNKNOWN);
  const settled = settleOrder(reconciling, verifier);
  assert.equal(settled.state, OrderState.SETTLED);
}

/**
 * Confirms a prevented assignment keeps the attempt, and the next quote must increment it.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the used attempt can be assigned again.
 */
function attemptIncreasesAfterInvalidation(): void {
  const assigned = assignOrder(createLockedOrder(ORDER_ID, intent()), signedQuote(1n), NOW);
  expectCode(() => invalidateAssignment(assigned, false), ProtocolCode.INVALID_TRANSITION);
  const locked = invalidateAssignment(assigned, true);
  assert.equal(locked.state, OrderState.LOCKED);
  assert.equal(locked.attempt, 1n);
  expectCode(() => assignOrder(locked, signedQuote(1n), NOW), ProtocolCode.ATTEMPT_NOT_INCREASING);
  const next = assignOrder(locked, signedQuote(2n), NOW);
  assert.equal(next.attempt, 2n);
  assert.equal(next.state, OrderState.ASSIGNED);
}

/**
 * Confirms each provider reference can be used once.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a repeated reference is accepted.
 */
function providerReferenceIsUnique(): void {
  const assigned = assignOrder(createLockedOrder(ORDER_ID, intent()), signedQuote(1n), NOW);
  const paying = markPaymentInitiated(assigned, PROVIDER_REF, []);
  assert.equal(paying.providerRef, PROVIDER_REF);
  const otherId = `0x${"12".repeat(32)}` as Bytes32;
  const other = assignOrder(createLockedOrder(otherId, intent()), signedQuote(1n, otherId), NOW);
  expectCode(() => markPaymentInitiated(other, PROVIDER_REF, [PROVIDER_REF]), ProtocolCode.DUPLICATE_PROVIDER_REF);
  assert.equal(markPaymentInitiated(other, OTHER_REF, [PROVIDER_REF]).providerRef, OTHER_REF);
}

/**
 * Confirms verified failure can reopen or cancel, and a cancelled order cannot be executed.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a new attempt is blocked after verified failure, or a cancelled order runs.
 */
function verifiedFailureReopensOrCancels(): void {
  const reconciling = enterReconciliation(
    markPaymentInitiated(
      assignOrder(createLockedOrder(ORDER_ID, intent()), signedQuote(1n), NOW),
      PROVIDER_REF,
      [],
    ),
    "PENDING",
  );
  expectCode(
    () => recordTerminalFailure(reconciling, { verifiedTerminal: true, timedOutOnly: false }, {
      isVerifier: true,
      isSettler: true,
    }),
    ProtocolCode.UNAUTHORIZED_ATTESTATION,
  );
  const failed = recordTerminalFailure(
    reconciling,
    { verifiedTerminal: true, timedOutOnly: false },
    verifier,
  );
  assert.equal(failed.state, OrderState.FINAL_FAILED);
  const reopened = reopenAfterTerminalFailure(failed);
  assert.equal(reopened.state, OrderState.LOCKED);
  assert.equal(reopened.attempt, 1n);
  assert.equal(assignOrder(reopened, signedQuote(2n), NOW).state, OrderState.ASSIGNED);

  const cancelled = cancelOrder(failed);
  assert.equal(cancelled.state, OrderState.CANCELLED);
  expectCode(() => assignOrder(cancelled, signedQuote(2n), NOW), ProtocolCode.TERMINAL_ORDER);
  expectCode(() => markPaymentInitiated(cancelled, OTHER_REF, []), ProtocolCode.TERMINAL_ORDER);
  expectCode(() => settleOrder(cancelled, verifier), ProtocolCode.TERMINAL_ORDER);
}

/**
 * Confirms cancel from LOCKED and rejection of the moves the lifecycle omits.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a locked order cannot cancel or an illegal move is accepted.
 */
function terminalAndInvalidTransitions(): void {
  const locked = createLockedOrder(ORDER_ID, intent());
  assert.equal(cancelOrder(locked).state, OrderState.CANCELLED);
  const assigned = assignOrder(createLockedOrder(ORDER_ID, intent()), signedQuote(1n), NOW);
  expectCode(() => cancelOrder(assigned), ProtocolCode.INVALID_TRANSITION);
  expectCode(() => settleOrder(assigned, verifier), ProtocolCode.INVALID_TRANSITION);
  expectCode(() => enterReconciliation(assigned, "UNKNOWN"), ProtocolCode.INVALID_TRANSITION);
  expectCode(
    () => assignOrder(locked, signedQuote(1n), DEADLINE + 1n),
    ProtocolCode.QUOTE_EXPIRED,
  );
  expectCode(() => cancelOrder(cancelOrder(locked)), ProtocolCode.TERMINAL_ORDER);
}

/**
 * Confirms non-terminal attestation names are rejected.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If PENDING is accepted as an attestation status.
 */
function attestationStatusIsTerminalOnly(): void {
  const json = {
    orderId: ORDER_ID,
    attempt: "1",
    settler: SETTLER,
    recipientCommitment: COMMITMENT,
    settlementAsset: ASSET,
    principalUsdc: "1000000",
    feeUsdc: "25000",
    amountInrPaise: "8350000",
    providerRefHash: PROVIDER_REF,
    status: AttestationStatus.FINAL_FAILURE,
    timestamp: "1700000001",
  };
  assert.equal(attestationFromJson(json).status, AttestationStatus.FINAL_FAILURE);
  expectCode(
    () => attestationFromJson({ ...json, status: "PENDING" }),
    ProtocolCode.INVALID_POLICY,
  );
}

/**
 * Confirms a decision cannot leave the candidate set or skip fresh-state validation.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an out-of-set selection or a stale hash is accepted.
 */
function decisionsStayInsideCandidates(): void {
  const hash = `0x${"77".repeat(32)}`;
  const decision: AgentDecision = {
    candidates: [{ candidateId: "quote-a" }, { candidateId: "quote-b" }],
    selectedCandidateId: "quote-a",
    selectionMode: SelectionMode.JEV_ASSISTED,
    confidenceBps: 8_000n,
    summary: "Lower fee inside the same minimum INR.",
    inputStateHash: hash as Bytes32,
    modelLatencyMs: 40n,
  };
  assert.doesNotThrow(() => assertAdvisoryDecision({ decision, freshStateHash: hash as Bytes32 }));
  expectCode(
    () => assertAdvisoryDecision({
      decision: { ...decision, selectedCandidateId: "quote-c" },
      freshStateHash: hash as Bytes32,
    }),
    ProtocolCode.DECISION_REJECTED,
  );
  expectCode(
    () => assertAdvisoryDecision({ decision, freshStateHash: `0x${"78".repeat(32)}` as Bytes32 }),
    ProtocolCode.DECISION_REJECTED,
  );
  assert.doesNotThrow(() => assertAdvisoryDecision({
    decision: {
      ...decision,
      selectionMode: SelectionMode.ABSTAINED,
      selectedCandidateId: null,
    },
    freshStateHash: hash as Bytes32,
  }));
  expectCode(
    () => assertAdvisoryDecision({
      decision: {
        ...decision,
        selectionMode: SelectionMode.ABSTAINED,
        selectedCandidateId: "quote-a",
      },
      freshStateHash: hash as Bytes32,
    }),
    ProtocolCode.DECISION_REJECTED,
  );
}

/**
 * Confirms policy limits and that simulated fiat liquidity is not bond.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an over-fee order passes or mismatched bond is accepted.
 */
function policyAndBondIdentity(): void {
  assert.doesNotThrow(() => assertExecutionPolicy({
    maxOrderAmount: 2_000_000n,
    maxDailySpend: 5_000_000n,
    maxFee: 50_000n,
    maxSlippageBps: 100n,
    allowedAssets: [ASSET],
    allowedChains: [296n],
    expiry: DEADLINE,
  }, {
    orderAmountUsdc: 1_000_000n,
    feeUsdc: 25_000n,
    spentTodayUsdc: 0n,
    asset: ASSET,
    chainId: 296n,
    now: NOW,
  }));
  expectCode(() => assertExecutionPolicy({
    maxOrderAmount: 2_000_000n,
    maxDailySpend: 5_000_000n,
    maxFee: 10_000n,
    maxSlippageBps: 100n,
    allowedAssets: [ASSET],
    allowedChains: [296n],
    expiry: DEADLINE,
  }, {
    orderAmountUsdc: 1_000_000n,
    feeUsdc: 25_000n,
    spentTodayUsdc: 0n,
    asset: ASSET,
    chainId: 296n,
    now: NOW,
  }), ProtocolCode.FEE_EXCEEDED);

  assert.doesNotThrow(() => assertSettlerState({
    agentId: `0x${"99".repeat(32)}`,
    ensNamehash: `0x${"ab".repeat(32)}` as Bytes32,
    account: SETTLER,
    totalBond: 1_000n,
    reservedBond: 400n,
    availableBond: 600n,
    reportedFiatLiquidity: 9_000_000n,
    outstandingExposure: 0n,
    availability: SettlerAvailability.ACTIVE,
  }));
  expectCode(() => assertSettlerState({
    agentId: `0x${"99".repeat(32)}`,
    ensNamehash: `0x${"ab".repeat(32)}` as Bytes32,
    account: SETTLER,
    totalBond: 1_000n,
    reservedBond: 400n,
    availableBond: 1_000n,
    reportedFiatLiquidity: 9_000_000n,
    outstandingExposure: 0n,
    availability: SettlerAvailability.ACTIVE,
  }), ProtocolCode.BOND_EXCEEDED);
}

/**
 * Confirms the recipient commitment hides the identifier and the provider hash is scoped.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the salt, case, or provider id does not change the hash as specified.
 */
function commitmentAndProviderHash(): void {
  const salt = `0x${"12".repeat(32)}`;
  const first = recipientCommitment(ORDER_ID, " Payee@Example ", salt);
  const second = recipientCommitment(ORDER_ID, "payee@example", salt);
  assert.equal(normalizeRecipient(" Payee@Example "), "payee@example");
  assert.equal(first, second);
  assert.notEqual(first, recipientCommitment(ORDER_ID, "payee@example", `0x${"13".repeat(32)}`));
  const provider = `0x${"21".repeat(32)}`;
  const otherProvider = `0x${"22".repeat(32)}`;
  assert.notEqual(hashProviderReference(provider, "ref-1"), hashProviderReference(otherProvider, "ref-1"));
  assert.equal(utcDayStart(86_400n + 10n), 86_400n);
  expectCode(() => recipientCommitment(ORDER_ID, "   ", salt), ProtocolCode.INVALID_POLICY);
}

test("a successful order settles once", settlesOnceFromPaying);
test("unknown provider status rejects reroute, timeout failure, and cancel", unknownStatusBlocksReroute);
test("reassignment uses the next attempt", attemptIncreasesAfterInvalidation);
test("each provider transfer reference is unique", providerReferenceIsUnique);
test("verified terminal failure can reopen or cancel, and cancelled cannot execute", verifiedFailureReopensOrCancels);
test("locked orders cancel and illegal transitions are rejected", terminalAndInvalidTransitions);
test("attestation JSON accepts only terminal outcomes", attestationStatusIsTerminalOnly);
test("a decision cannot leave the candidate set or skip fresh state", decisionsStayInsideCandidates);
test("policy limits bind the order and simulated fiat is not bond", policyAndBondIdentity);
test("recipient commitments and provider references stay off the raw identifier", commitmentAndProviderHash);
