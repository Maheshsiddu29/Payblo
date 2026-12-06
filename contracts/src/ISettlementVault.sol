// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {PaybloTypes} from "./PaybloTypes.sol";

/// @title ISettlementVault
/// @notice Required vault operations for Phase 2. This file has no balances or transfers.
/// @dev The implementation must use integer token units, keep customer deposits apart
///      from settler bonds, and credit only the service fee as settler revenue.
///      Principal is reimbursement. A timeout is not terminal failure. Pending and
///      unknown provider status must leave locked funds and exposure in place.
interface ISettlementVault {
    /// @notice The requested state change is not in the lifecycle.
    /// @param fromState State before the call.
    /// @param toState State the call tried to enter.
    error InvalidTransition(PaybloTypes.OrderState fromState, PaybloTypes.OrderState toState);

    /// @notice Principal plus fee is above the locked authorization, or principal is zero.
    /// @param totalDebitUsdc principalUsdc + feeUsdc, in native token units.
    /// @param maxDebitUsdc Locked authorization, in native token units.
    error BudgetExceeded(uint256 totalDebitUsdc, uint256 maxDebitUsdc);

    /// @notice The service fee is above the authorized maximum.
    /// @param feeUsdc Proposed fee, in native token units.
    /// @param maxFeeUsdc Authorized maximum fee, in native token units.
    error FeeExceeded(uint256 feeUsdc, uint256 maxFeeUsdc);

    /// @notice The recipient would receive less than the authorized minimum.
    /// @param amountInrPaise Proposed recipient amount, in paise.
    /// @param minInrPaise Authorized minimum, in paise.
    error BelowMinimum(uint256 amountInrPaise, uint256 minInrPaise);

    /// @notice Provider status is pending or unknown, so funds cannot move or be rerouted.
    /// @param orderId Order that is still unresolved.
    error ProviderStatusUnresolved(bytes32 orderId);

    /// @notice A timeout was offered as proof that the payout failed.
    /// @param orderId Order the timeout refers to.
    error TimeoutNotFailure(bytes32 orderId);

    /// @notice The order is settled or cancelled.
    /// @param orderId Order that can no longer change.
    error TerminalOrder(bytes32 orderId);

    /// @notice The quote attempt is not the order's current attempt plus one.
    /// @param currentAttempt Attempt stored on the order.
    /// @param proposedAttempt Attempt on the quote.
    error AttemptNotIncreasing(uint256 currentAttempt, uint256 proposedAttempt);

    /// @notice This provider reference was already used.
    /// @param providerRef Rejected reference.
    error DuplicateProviderRef(bytes32 providerRef);

    /// @notice The settler tried to attest its own payout.
    /// @param settler Settler named in the attestation.
    error SettlerCannotAttest(address settler);

    /// @notice The caller is not the authorized verifier.
    /// @param caller Account that sent the transaction.
    error UnauthorizedVerifier(address caller);

    /// @notice Deposits settlement-asset units into the caller's available balance.
    /// @dev Increases available balance only. It does not lock funds or change a bond.
    ///      Reverts if amountUsdc is zero or the token transfer delivers a different amount.
    /// @param amountUsdc Native token units to credit.
    function deposit(uint256 amountUsdc) external;

    /// @notice Creates an order and locks the customer's maximum debit.
    /// @dev Moves maxDebitUsdc from available to locked. The raw recipient id is not
    ///      an argument. Reverts if the owner lacks available balance, the debit or
    ///      minimum INR is zero, or the deadline is not in the future. Reverts if
    ///      intentId is zero or this owner already consumed it into an order; this is
    ///      the exact on-chain link between an intent and the order it created, and an
    ///      indexer must read it from IntentConsumed rather than infer it.
    /// @param intent Customer authorization. Amounts are native units or paise.
    /// @return orderId Id of the new order, which starts in LOCKED at attempt zero.
    function createAndLockOrder(PaybloTypes.PayoutIntent calldata intent) external returns (bytes32 orderId);

    /// @notice Assigns a signed quote and reserves the settler's bond.
    /// @dev Allowed from LOCKED only. The attempt must be current plus one. Principal
    ///      plus fee must fit in the locked debit, the fee must fit in maxFeeUsdc, and
    ///      the INR amount must meet the minimum. Reserves exactly principalUsdc as bond.
    ///      Reverts if the signature does not recover quote.settler or the quote is expired.
    ///      This function does not start the off-chain transfer.
    /// @param quote Quote fields bound to the order, attempt, and amounts.
    /// @param signature 65-byte settler signature over the Quote EIP-712 digest.
    function assignQuote(PaybloTypes.Quote calldata quote, bytes calldata signature) external;

    /// @notice Returns an assigned order to LOCKED when payment cannot start.
    /// @dev Releases the bond reserved for this attempt. The attempt id stays
    ///      consumed. Reverts if payment was already initiated.
    /// @param orderId Order whose assignment is invalidated.
    function invalidateAssignment(bytes32 orderId) external;

    /// @notice Binds the provider reference and moves ASSIGNED to PAYING.
    /// @dev Call this before the external payout. The hash must be
    ///      provider-scoped and unused. Reverts when the quote or order deadline
    ///      has already passed. After this call, a deadline alone cannot cancel
    ///      or reassign the order.
    /// @param orderId Order whose payment is starting.
    /// @param attempt Attempt that was assigned.
    /// @param providerRefHash keccak256 of the provider id and the provider's reference.
    function markPaymentInitiated(bytes32 orderId, uint256 attempt, bytes32 providerRefHash) external;

    /// @notice Moves PAYING to RECONCILING without releasing funds or bond.
    /// @dev Does not mean the payout failed. The attempt, provider hash, lock,
    ///      reservation, and exposure stay in place.
    /// @param orderId Order entering reconciliation.
    function markReconciling(bytes32 orderId) external;

    /// @notice Releases a verified successful payout.
    /// @dev Caller must be the verifier and must not be the attestation settler.
    ///      Allowed from PAYING or RECONCILING. Status must be SUCCESS. Credits only
    ///      feeUsdc as earned fees, pays principalUsdc as reimbursement, returns any
    ///      unused locked authorization to available balance, and releases bond and
    ///      exposure. Reverts if the order is already settled.
    /// @param attestation Verifier evidence for this attempt.
    /// @param signature 65-byte verifier signature over the attestation digest.
    function releaseAfterSuccess(PaybloTypes.PayoutAttestation calldata attestation, bytes calldata signature) external;

    /// @notice Records verified terminal non-payment.
    /// @dev Caller must be the verifier and must not be the attestation settler.
    ///      Allowed from PAYING or RECONCILING. Status must be FINAL_FAILURE.
    ///      Reverts if the only evidence is a timeout. Does not refund and does not
    ///      open a new attempt by itself.
    /// @param attestation Verifier evidence for this attempt.
    /// @param signature 65-byte verifier signature over the attestation digest.
    function recordTerminalFailure(PaybloTypes.PayoutAttestation calldata attestation, bytes calldata signature)
        external;

    /// @notice Returns a verified failure to LOCKED so another attempt can be assigned.
    /// @dev Customer funds stay locked. The used attempt is not reused. Reverts
    ///      unless terminal non-payment was verified and the deadline still holds.
    /// @param orderId Order to reopen.
    function reopenOrder(bytes32 orderId) external;

    /// @notice Cancels a locked order, or a verified final failure.
    /// @dev Returns the locked authorization to the customer's available balance.
    ///      Reverts from ASSIGNED, PAYING, RECONCILING, SETTLED, and CANCELLED.
    /// @param orderId Order to cancel.
    function cancelOrder(bytes32 orderId) external;

    /// @notice Withdraws available settlement funds to the caller.
    /// @dev Cannot spend locked funds. Reverts if amountUsdc is zero or above
    ///      the caller's available balance.
    /// @param amountUsdc Native token units to withdraw.
    function withdraw(uint256 amountUsdc) external;
}
