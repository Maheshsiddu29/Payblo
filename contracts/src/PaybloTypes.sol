// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title PaybloTypes
/// @notice Shared enums and structs for the settlement protocol.
/// @dev Amounts named Usdc are native units of the configured settlement asset.
///      The decimals of that asset are not assumed here. INR amounts are paise.
///      The recipient commitment is keccak256 of a domain separator, the order id,
///      the hash of the normalized recipient, and a random salt. The recipient and
///      salt stay off chain.
library PaybloTypes {
    /// @notice Canonical order states. The numeric order is part of the ABI.
    /// @dev Allowed moves are LOCKED to ASSIGNED or CANCELLED, ASSIGNED to PAYING,
    ///      ASSIGNED to LOCKED only when initiation is prevented, PAYING to
    ///      RECONCILING, SETTLED, or FINAL_FAILED, RECONCILING to SETTLED or
    ///      FINAL_FAILED, and FINAL_FAILED to LOCKED or CANCELLED. SETTLED and
    ///      CANCELLED are terminal.
    enum OrderState {
        LOCKED,
        ASSIGNED,
        PAYING,
        RECONCILING,
        FINAL_FAILED,
        SETTLED,
        CANCELLED
    }

    /// @notice Terminal attestation outcomes.
    /// @dev SUCCESS is 0 and FINAL_FAILURE is 1. Pending and unknown are not values
    ///      of this enum. The same order is used by the EIP-712 uint8 field.
    enum AttestationStatus {
        SUCCESS,
        FINAL_FAILURE
    }

    /// @notice Customer risk setting for quote selection.
    /// @dev This does not raise a debit ceiling, a fee ceiling, or the minimum INR amount.
    enum RiskPreference {
        CONSERVATIVE,
        BALANCED,
        AGGRESSIVE
    }

    /// @notice Customer authorization for one payout.
    /// @dev maxDebitUsdc is the amount locked at creation. principal plus fee must
    ///      stay within it. minInrPaise is the minimum the recipient must receive.
    /// @param intentId Unique intent id.
    /// @param owner Customer who funds the order.
    /// @param recipientCommitment Random 32-byte commitment bound to this order.
    /// @param settlementAsset Configured USDC-compatible token.
    /// @param maxDebitUsdc Maximum principal plus fee, in native token units.
    /// @param maxFeeUsdc Maximum service fee, in native token units.
    /// @param minInrPaise Minimum recipient amount, in paise.
    /// @param riskPreference Quote-selection preference.
    /// @param deadline Unix time in seconds after which a new quote is rejected.
    struct PayoutIntent {
        bytes32 intentId;
        address owner;
        bytes32 recipientCommitment;
        address settlementAsset;
        uint256 maxDebitUsdc;
        uint256 maxFeeUsdc;
        uint256 minInrPaise;
        RiskPreference riskPreference;
        uint256 deadline;
    }

    /// @notice Settler quote for one attempt.
    /// @dev Field order matches the EIP-712 Quote type. attempt must be the order's
    ///      current attempt plus one.
    /// @param orderId Order being quoted.
    /// @param attempt Monotonic attempt id.
    /// @param settler Settler account that signs the quote.
    /// @param recipientCommitment Commitment copied from the order.
    /// @param settlementAsset Token copied from the order.
    /// @param principalUsdc Reimbursement in native token units. This is not revenue.
    /// @param feeUsdc Service fee in native token units.
    /// @param amountInrPaise INR the recipient receives, in paise.
    /// @param expiry Unix time in seconds when the quote stops being assignable.
    /// @param nonce Settler nonce for this quote.
    struct Quote {
        bytes32 orderId;
        uint256 attempt;
        address settler;
        bytes32 recipientCommitment;
        address settlementAsset;
        uint256 principalUsdc;
        uint256 feeUsdc;
        uint256 amountInrPaise;
        uint256 expiry;
        uint256 nonce;
    }

    /// @notice Verifier statement that a provider payout reached a terminal result.
    /// @dev Field order matches the EIP-712 PayoutAttestation type. status is uint8
    ///      in that encoding. The settler named here cannot be the signer.
    /// @param orderId Order the evidence belongs to.
    /// @param attempt Attempt the evidence belongs to.
    /// @param settler Settler that initiated the transfer.
    /// @param recipientCommitment Commitment copied from the order.
    /// @param settlementAsset Token copied from the order.
    /// @param principalUsdc Reimbursement in native token units.
    /// @param feeUsdc Service fee in native token units.
    /// @param amountInrPaise INR amount in the provider evidence, in paise.
    /// @param providerRefHash Unique 32-byte provider reference for this attempt.
    /// @param status SUCCESS or FINAL_FAILURE.
    /// @param timestamp Unix time in seconds when the verifier signed.
    struct PayoutAttestation {
        bytes32 orderId;
        uint256 attempt;
        address settler;
        bytes32 recipientCommitment;
        address settlementAsset;
        uint256 principalUsdc;
        uint256 feeUsdc;
        uint256 amountInrPaise;
        bytes32 providerRefHash;
        AttestationStatus status;
        uint256 timestamp;
    }
}
