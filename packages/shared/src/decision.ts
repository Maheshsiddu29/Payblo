import { ProtocolCode, ProtocolError } from "./errors.ts";
import { type Bytes32, parseBytes32 } from "./protocol.ts";

export const SelectionMode = {
  JEV_ASSISTED: "JEV_ASSISTED",
  DETERMINISTIC: "DETERMINISTIC",
  ABSTAINED: "ABSTAINED",
  FALLBACK: "FALLBACK",
} as const;

export type SelectionMode = (typeof SelectionMode)[keyof typeof SelectionMode];

export type CandidateAction = {
  candidateId: string;
};

export type AgentDecision = {
  candidates: readonly CandidateAction[];
  selectedCandidateId: string | null;
  selectionMode: SelectionMode;
  confidenceBps: bigint | null;
  summary: string;
  inputStateHash: Bytes32;
  modelLatencyMs: bigint | null;
};

export type DecisionReceipt = {
  decision: AgentDecision;
  freshStateHash: Bytes32;
};

/**
 * Checks that a decision stays inside the candidate set and the fresh state.
 *
 * Inputs:
 *   receipt - The recorded decision and the state hash observed before execution.
 *   A receipt does not authorize spending, signing, or a successful payout.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError DECISION_REJECTED - If the selection is outside the candidate set,
 *   abstention still names a candidate, confidence or latency is out of range,
 *   or the fresh state hash differs from the decision input.
 *   ProtocolError INVALID_ADDRESS - If a state hash is not 32 bytes.
 */
export function assertAdvisoryDecision(receipt: DecisionReceipt): void {
  const decision = receipt.decision;
  const inputHash = parseBytes32(decision.inputStateHash);
  const freshHash = parseBytes32(receipt.freshStateHash);
  if (inputHash !== freshHash) {
    throw new ProtocolError(
      ProtocolCode.DECISION_REJECTED,
      "Selection must be revalidated against fresh state",
    );
  }
  const ids = decision.candidates.map((candidate) => candidate.candidateId);
  if (ids.some((id) => id.trim().length === 0) || new Set(ids).size !== ids.length) {
    throw new ProtocolError(ProtocolCode.DECISION_REJECTED, "Candidate ids must be unique and non-empty");
  }
  if (decision.confidenceBps !== null && (decision.confidenceBps < 0n || decision.confidenceBps > 10_000n)) {
    throw new ProtocolError(ProtocolCode.DECISION_REJECTED, "Confidence must be from 0 to 10000 basis points");
  }
  if (decision.modelLatencyMs !== null && decision.modelLatencyMs < 0n) {
    throw new ProtocolError(ProtocolCode.DECISION_REJECTED, "Model latency must not be negative");
  }
  if (decision.selectionMode === SelectionMode.ABSTAINED) {
    if (decision.selectedCandidateId !== null) {
      throw new ProtocolError(ProtocolCode.DECISION_REJECTED, "Abstention cannot select a candidate");
    }
    return;
  }
  if (decision.selectedCandidateId === null || !ids.includes(decision.selectedCandidateId)) {
    throw new ProtocolError(
      ProtocolCode.DECISION_REJECTED,
      "Selected candidate is outside the candidate set",
    );
  }
}
