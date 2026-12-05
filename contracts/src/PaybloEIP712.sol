// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {PaybloTypes} from "./PaybloTypes.sol";

/// @title PaybloEIP712
/// @notice EIP-712 digests for settlement quotes and payout attestations.
/// @dev This contract holds no tokens and does not settle an order. Domain name is
///      "Payblo" and version is "1". OpenZeppelin binds the digest to the current
///      chain id and to this contract's address. Field order is significant.
contract PaybloEIP712 is EIP712 {
    /// @notice EIP-712 type hash for Quote.
    /// @dev Do not reorder the fields. They must match the TypeScript Quote type.
    bytes32 public constant QUOTE_TYPEHASH = keccak256(
        "Quote(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,uint256 expiry,uint256 nonce)"
    );

    /// @notice EIP-712 type hash for PayoutAttestation.
    /// @dev status is uint8. SUCCESS is 0 and FINAL_FAILURE is 1.
    bytes32 public constant ATTESTATION_TYPEHASH = keccak256(
        "PayoutAttestation(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,bytes32 providerRefHash,uint8 status,uint256 timestamp)"
    );

    /// @notice Sets the fixed EIP-712 name and version.
    /// @dev Chain id and the verifying contract come from execution, not from arguments.
    constructor() EIP712("Payblo", "1") {}

    /// @notice Returns the digest a settler signs for a quote.
    /// @dev Hashes the Quote fields in type order and applies the EIP-712 domain.
    ///      Does not recover a signer and does not broadcast a transaction.
    /// @param quote Quote whose amounts are native token units or paise.
    /// @return digest 32-byte EIP-712 digest.
    function hashQuote(PaybloTypes.Quote calldata quote) external view returns (bytes32 digest) {
        digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    QUOTE_TYPEHASH,
                    quote.orderId,
                    quote.attempt,
                    quote.settler,
                    quote.recipientCommitment,
                    quote.settlementAsset,
                    quote.principalUsdc,
                    quote.feeUsdc,
                    quote.amountInrPaise,
                    quote.expiry,
                    quote.nonce
                )
            )
        );
    }

    /// @notice Returns the digest a verifier signs for a payout attestation.
    /// @dev The settler in the attestation is a signed field, not the signer.
    ///      Does not recover a signer and does not broadcast a transaction.
    /// @param attestation Attestation whose status is SUCCESS or FINAL_FAILURE.
    /// @return digest 32-byte EIP-712 digest.
    function hashAttestation(PaybloTypes.PayoutAttestation calldata attestation)
        external
        view
        returns (bytes32 digest)
    {
        digest = _hashTypedDataV4(
            keccak256(
                abi.encode(
                    ATTESTATION_TYPEHASH,
                    attestation.orderId,
                    attestation.attempt,
                    attestation.settler,
                    attestation.recipientCommitment,
                    attestation.settlementAsset,
                    attestation.principalUsdc,
                    attestation.feeUsdc,
                    attestation.amountInrPaise,
                    attestation.providerRefHash,
                    attestation.status,
                    attestation.timestamp
                )
            )
        );
    }
}
