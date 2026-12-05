import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ATTESTATION_TYPE_STRING,
  ATTESTATION_TYPES,
  AttestationStatus,
  QUOTE_TYPE_STRING,
  QUOTE_TYPES,
  attestationFromJson,
  attestationTypeHash,
  hashAttestation,
  hashQuote,
  quoteFromJson,
  quoteTypeHash,
  type Eip712Domain,
  type PayoutAttestation,
  type Quote,
} from "../src/index.ts";

type Fixture = {
  domain: { chainId: string; verifyingContract: string };
  quote: {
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
  attestation: {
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
  quoteTypehash: string;
  attestationTypehash: string;
  quoteDigest: string;
  attestationDigest: string;
};

const fixture = JSON.parse(readFileSync(new URL("./fixtures/digests.json", import.meta.url), "utf8")) as Fixture;

/**
 * Reads the synthetic domain from the shared fixture.
 *
 * Inputs: none.
 *
 * Returns:
 *   Chain id and verifying contract. These are test values, not a deployment.
 *
 * Errors: None. The fixture is static.
 */
function domain(): Eip712Domain {
  return {
    chainId: BigInt(fixture.domain.chainId),
    verifyingContract: fixture.domain.verifyingContract as Eip712Domain["verifyingContract"],
  };
}

/**
 * Reads the synthetic quote from the shared fixture.
 *
 * Inputs: none.
 *
 * Returns:
 *   The quote whose digest Solidity must reproduce.
 *
 * Errors:
 *   ProtocolError - If the fixture amounts or addresses are invalid.
 */
function quote(): Quote {
  return quoteFromJson(fixture.quote);
}

/**
 * Reads the synthetic attestation from the shared fixture.
 *
 * Inputs: none.
 *
 * Returns:
 *   The attestation whose digest Solidity must reproduce.
 *
 * Errors:
 *   ProtocolError - If the fixture amounts, addresses, or status are invalid.
 */
function attestation(): PayoutAttestation {
  return attestationFromJson(fixture.attestation);
}

/**
 * Confirms the documented type strings match the field lists and the fixture hashes.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a field moves or the type hash differs from Solidity's fixture value.
 */
function typeHashesMatchFieldOrder(): void {
  const quoteString = `Quote(${QUOTE_TYPES.Quote.map((field) => `${field.type} ${field.name}`).join(",")})`;
  const attestationString = `PayoutAttestation(${ATTESTATION_TYPES.PayoutAttestation.map((field) => `${field.type} ${field.name}`).join(",")})`;
  assert.equal(quoteString, QUOTE_TYPE_STRING);
  assert.equal(attestationString, ATTESTATION_TYPE_STRING);
  assert.equal(quoteTypeHash(), fixture.quoteTypehash);
  assert.equal(attestationTypeHash(), fixture.attestationTypehash);
}

/**
 * Confirms TypeScript and the fixture, which Solidity also checks, share both digests.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If either digest differs from the fixture.
 */
function digestsMatchFixture(): void {
  assert.equal(hashQuote(domain(), quote()), fixture.quoteDigest);
  assert.equal(hashAttestation(domain(), attestation()), fixture.attestationDigest);
}

/**
 * Confirms every signed quote and attestation field changes the digest.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a changed field keeps the same digest.
 */
function changedFieldsChangeDigests(): void {
  const baseQuote = quote();
  const quoteDigest = hashQuote(domain(), baseQuote);
  const quoteChanges: Quote[] = [
    { ...baseQuote, orderId: `0x${"12".repeat(32)}` },
    { ...baseQuote, attempt: baseQuote.attempt + 1n },
    { ...baseQuote, settler: `0x${"23".repeat(20)}` },
    { ...baseQuote, recipientCommitment: `0x${"34".repeat(32)}` },
    { ...baseQuote, settlementAsset: `0x${"45".repeat(20)}` },
    { ...baseQuote, principalUsdc: baseQuote.principalUsdc + 1n },
    { ...baseQuote, feeUsdc: baseQuote.feeUsdc + 1n },
    { ...baseQuote, amountInrPaise: baseQuote.amountInrPaise + 1n },
    { ...baseQuote, expiry: baseQuote.expiry + 1n },
    { ...baseQuote, nonce: baseQuote.nonce + 1n },
  ];
  for (const changed of quoteChanges) {
    assert.notEqual(hashQuote(domain(), changed), quoteDigest);
  }

  const baseAttestation = attestation();
  const attestationDigest = hashAttestation(domain(), baseAttestation);
  assert.notEqual(
    hashAttestation(domain(), { ...baseAttestation, providerRefHash: `0x${"56".repeat(32)}` }),
    attestationDigest,
  );
  assert.notEqual(
    hashAttestation(domain(), { ...baseAttestation, status: AttestationStatus.FINAL_FAILURE }),
    attestationDigest,
  );
  assert.notEqual(
    hashAttestation(domain(), { ...baseAttestation, timestamp: baseAttestation.timestamp + 1n }),
    attestationDigest,
  );
}

test("EIP-712 type strings keep the documented field order", typeHashesMatchFieldOrder);
test("quote and attestation digests match the shared Solidity fixture", digestsMatchFixture);
test("changing a signed field changes the digest", changedFieldsChangeDigests);
