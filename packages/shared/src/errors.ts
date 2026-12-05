export const ProtocolCode = {
  AMOUNT_NEGATIVE: "AMOUNT_NEGATIVE",
  AMOUNT_OVERFLOW: "AMOUNT_OVERFLOW",
  AMOUNT_FORMAT: "AMOUNT_FORMAT",
  BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
  FEE_EXCEEDED: "FEE_EXCEEDED",
  BELOW_MINIMUM: "BELOW_MINIMUM",
  INSUFFICIENT_FUNDS: "INSUFFICIENT_FUNDS",
  BOND_EXCEEDED: "BOND_EXCEEDED",
  INVALID_TRANSITION: "INVALID_TRANSITION",
  ATTEMPT_NOT_INCREASING: "ATTEMPT_NOT_INCREASING",
  DUPLICATE_PROVIDER_REF: "DUPLICATE_PROVIDER_REF",
  STATUS_UNKNOWN: "STATUS_UNKNOWN",
  TIMEOUT_NOT_FAILURE: "TIMEOUT_NOT_FAILURE",
  TERMINAL_ORDER: "TERMINAL_ORDER",
  UNAUTHORIZED_ATTESTATION: "UNAUTHORIZED_ATTESTATION",
  QUOTE_MISMATCH: "QUOTE_MISMATCH",
  QUOTE_EXPIRED: "QUOTE_EXPIRED",
  SIGNATURE_SHAPE: "SIGNATURE_SHAPE",
  INVALID_ADDRESS: "INVALID_ADDRESS",
  INVALID_POLICY: "INVALID_POLICY",
  DECISION_REJECTED: "DECISION_REJECTED",
} as const;

export type ProtocolCode = (typeof ProtocolCode)[keyof typeof ProtocolCode];

/**
 * Rejects a protocol rule without treating the result as success.
 *
 * Inputs:
 *   code - Stable rejection code from ProtocolCode.
 *   message - What failed. Must not include secrets or a raw recipient id.
 *
 * Returns:
 *   An Error named ProtocolError.
 *
 * Errors: None.
 */
export class ProtocolError extends Error {
  readonly code: ProtocolCode;

  constructor(code: ProtocolCode, message: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}
