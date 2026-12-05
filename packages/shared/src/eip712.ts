import { hashTypedData, keccak256, toBytes, type Hex } from "viem";
import {
  ATTESTATION_STATUS_CODE,
  type Address,
  type PayoutAttestation,
  type Quote,
} from "./protocol.ts";

export const PROTOCOL_NAME = "Payblo";
export const PROTOCOL_VERSION = "1";

export const QUOTE_TYPE_STRING =
  "Quote(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,uint256 expiry,uint256 nonce)";

export const ATTESTATION_TYPE_STRING =
  "PayoutAttestation(bytes32 orderId,uint256 attempt,address settler,bytes32 recipientCommitment,address settlementAsset,uint256 principalUsdc,uint256 feeUsdc,uint256 amountInrPaise,bytes32 providerRefHash,uint8 status,uint256 timestamp)";

export const QUOTE_TYPES = {
  Quote: [
    { name: "orderId", type: "bytes32" },
    { name: "attempt", type: "uint256" },
    { name: "settler", type: "address" },
    { name: "recipientCommitment", type: "bytes32" },
    { name: "settlementAsset", type: "address" },
    { name: "principalUsdc", type: "uint256" },
    { name: "feeUsdc", type: "uint256" },
    { name: "amountInrPaise", type: "uint256" },
    { name: "expiry", type: "uint256" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export const ATTESTATION_TYPES = {
  PayoutAttestation: [
    { name: "orderId", type: "bytes32" },
    { name: "attempt", type: "uint256" },
    { name: "settler", type: "address" },
    { name: "recipientCommitment", type: "bytes32" },
    { name: "settlementAsset", type: "address" },
    { name: "principalUsdc", type: "uint256" },
    { name: "feeUsdc", type: "uint256" },
    { name: "amountInrPaise", type: "uint256" },
    { name: "providerRefHash", type: "bytes32" },
    { name: "status", type: "uint8" },
    { name: "timestamp", type: "uint256" },
  ],
} as const;

export type Eip712Domain = {
  chainId: bigint;
  verifyingContract: Address;
};

/**
 * Hashes the canonical Quote type string.
 *
 * Inputs: none.
 *
 * Returns:
 *   The EIP-712 type hash for Quote.
 *
 * Errors: None.
 */
export function quoteTypeHash(): Hex {
  return keccak256(toBytes(QUOTE_TYPE_STRING));
}

/**
 * Hashes the canonical PayoutAttestation type string.
 *
 * Inputs: none.
 *
 * Returns:
 *   The EIP-712 type hash for PayoutAttestation. Status is uint8.
 *
 * Errors: None.
 */
export function attestationTypeHash(): Hex {
  return keccak256(toBytes(ATTESTATION_TYPE_STRING));
}

/**
 * Computes the EIP-712 digest for a settlement quote.
 *
 * Inputs:
 *   domain - Chain id and verifying contract. The name is Payblo and the version is 1.
 *   quote - Signed fields, in the Quote type order.
 *
 * Returns:
 *   The 32-byte digest a settler signs. This does not sign or broadcast anything.
 *
 * Errors: None. viem rejects a malformed address or hash before returning.
 */
export function hashQuote(domain: Eip712Domain, quote: Quote): Hex {
  return hashTypedData({
    domain: typedDomain(domain),
    types: QUOTE_TYPES,
    primaryType: "Quote",
    message: quote,
  });
}

/**
 * Computes the EIP-712 digest for a payout attestation.
 *
 * Inputs:
 *   domain - Chain id and verifying contract. The name is Payblo and the version is 1.
 *   attestation - Signed fields. SUCCESS encodes as 0 and FINAL_FAILURE as 1.
 *
 * Returns:
 *   The 32-byte digest the verifier signs. This does not sign or broadcast anything.
 *
 * Errors: None. viem rejects a malformed address or hash before returning.
 */
export function hashAttestation(domain: Eip712Domain, attestation: PayoutAttestation): Hex {
  return hashTypedData({
    domain: typedDomain(domain),
    types: ATTESTATION_TYPES,
    primaryType: "PayoutAttestation",
    message: {
      orderId: attestation.orderId,
      attempt: attestation.attempt,
      settler: attestation.settler,
      recipientCommitment: attestation.recipientCommitment,
      settlementAsset: attestation.settlementAsset,
      principalUsdc: attestation.principalUsdc,
      feeUsdc: attestation.feeUsdc,
      amountInrPaise: attestation.amountInrPaise,
      providerRefHash: attestation.providerRefHash,
      status: ATTESTATION_STATUS_CODE[attestation.status],
      timestamp: attestation.timestamp,
    },
  });
}

/**
 * Builds the viem domain from the fixed protocol name and version.
 *
 * Inputs:
 *   domain - Chain id and verifying contract.
 *
 * Returns:
 *   The EIP-712 domain used for Payblo digests.
 *
 * Errors: None.
 */
function typedDomain(domain: Eip712Domain): {
  name: string;
  version: string;
  chainId: bigint;
  verifyingContract: Address;
} {
  return {
    name: PROTOCOL_NAME,
    version: PROTOCOL_VERSION,
    chainId: domain.chainId,
    verifyingContract: domain.verifyingContract,
  };
}
