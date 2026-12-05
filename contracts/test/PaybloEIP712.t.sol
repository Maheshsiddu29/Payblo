// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {PaybloEIP712} from "../src/PaybloEIP712.sol";
import {PaybloTypes} from "../src/PaybloTypes.sol";

/// @notice Checks Quote and PayoutAttestation digests against the shared fixture.
/// @dev The fixture is synthetic. This test does not sign or broadcast.
contract PaybloEIP712Test is Test {
    PaybloEIP712 internal digests;
    string internal fixture;

    /// @notice Deploys the digest contract on the fixture chain id.
    /// @dev Chain id is set before deployment so the cached domain separator matches.
    function setUp() public {
        vm.chainId(296);
        digests = new PaybloEIP712();
        fixture = vm.readFile(string.concat(vm.projectRoot(), "/../packages/shared/test/fixtures/digests.json"));
    }

    /// @notice Confirms the deployed address and both digests match the shared fixture.
    /// @dev The verifying contract is the address of this test's PaybloEIP712 deployment.
    function test_fixtureDigestsMatchTypescriptVectors() public view {
        PaybloTypes.Quote memory quote = _quote();
        PaybloTypes.PayoutAttestation memory attestation = _attestation();
        bytes32 quoteDigest = digests.hashQuote(quote);
        bytes32 attestationDigest = digests.hashAttestation(attestation);

        assertEq(address(digests), vm.parseAddress(vm.parseJsonString(fixture, ".domain.verifyingContract")));
        assertEq(digests.QUOTE_TYPEHASH(), vm.parseBytes32(vm.parseJsonString(fixture, ".quoteTypehash")));
        assertEq(digests.ATTESTATION_TYPEHASH(), vm.parseBytes32(vm.parseJsonString(fixture, ".attestationTypehash")));
        assertEq(quoteDigest, vm.parseBytes32(vm.parseJsonString(fixture, ".quoteDigest")));
        assertEq(attestationDigest, vm.parseBytes32(vm.parseJsonString(fixture, ".attestationDigest")));
    }

    /// @notice Confirms a changed principal or attestation field changes the digest.
    function test_changedSignedFieldChangesDigest() public view {
        PaybloTypes.Quote memory quote = _quote();
        PaybloTypes.Quote memory otherQuote = _quote();
        otherQuote.principalUsdc += 1;
        assertTrue(digests.hashQuote(quote) != digests.hashQuote(otherQuote));

        PaybloTypes.PayoutAttestation memory attestation = _attestation();
        PaybloTypes.PayoutAttestation memory later = _attestation();
        later.timestamp += 1;
        assertTrue(digests.hashAttestation(attestation) != digests.hashAttestation(later));

        PaybloTypes.PayoutAttestation memory failed = _attestation();
        failed.status = PaybloTypes.AttestationStatus.FINAL_FAILURE;
        assertTrue(digests.hashAttestation(attestation) != digests.hashAttestation(failed));
    }

    /// @notice Reads the synthetic quote from the shared fixture.
    /// @return quote Quote fields used by both Solidity and TypeScript.
    function _quote() internal view returns (PaybloTypes.Quote memory quote) {
        quote = PaybloTypes.Quote({
            orderId: vm.parseBytes32(vm.parseJsonString(fixture, ".quote.orderId")),
            attempt: vm.parseUint(vm.parseJsonString(fixture, ".quote.attempt")),
            settler: vm.parseAddress(vm.parseJsonString(fixture, ".quote.settler")),
            recipientCommitment: vm.parseBytes32(vm.parseJsonString(fixture, ".quote.recipientCommitment")),
            settlementAsset: vm.parseAddress(vm.parseJsonString(fixture, ".quote.settlementAsset")),
            principalUsdc: vm.parseUint(vm.parseJsonString(fixture, ".quote.principalUsdc")),
            feeUsdc: vm.parseUint(vm.parseJsonString(fixture, ".quote.feeUsdc")),
            amountInrPaise: vm.parseUint(vm.parseJsonString(fixture, ".quote.amountInrPaise")),
            expiry: vm.parseUint(vm.parseJsonString(fixture, ".quote.expiry")),
            nonce: vm.parseUint(vm.parseJsonString(fixture, ".quote.nonce"))
        });
    }

    /// @notice Reads the synthetic attestation from the shared fixture.
    /// @return attestation Attestation fields used by both Solidity and TypeScript.
    function _attestation() internal view returns (PaybloTypes.PayoutAttestation memory attestation) {
        string memory status = vm.parseJsonString(fixture, ".attestation.status");
        PaybloTypes.AttestationStatus attestationStatus = keccak256(bytes(status)) == keccak256("SUCCESS")
            ? PaybloTypes.AttestationStatus.SUCCESS
            : PaybloTypes.AttestationStatus.FINAL_FAILURE;
        attestation = PaybloTypes.PayoutAttestation({
            orderId: vm.parseBytes32(vm.parseJsonString(fixture, ".attestation.orderId")),
            attempt: vm.parseUint(vm.parseJsonString(fixture, ".attestation.attempt")),
            settler: vm.parseAddress(vm.parseJsonString(fixture, ".attestation.settler")),
            recipientCommitment: vm.parseBytes32(vm.parseJsonString(fixture, ".attestation.recipientCommitment")),
            settlementAsset: vm.parseAddress(vm.parseJsonString(fixture, ".attestation.settlementAsset")),
            principalUsdc: vm.parseUint(vm.parseJsonString(fixture, ".attestation.principalUsdc")),
            feeUsdc: vm.parseUint(vm.parseJsonString(fixture, ".attestation.feeUsdc")),
            amountInrPaise: vm.parseUint(vm.parseJsonString(fixture, ".attestation.amountInrPaise")),
            providerRefHash: vm.parseBytes32(vm.parseJsonString(fixture, ".attestation.providerRefHash")),
            status: attestationStatus,
            timestamp: vm.parseUint(vm.parseJsonString(fixture, ".attestation.timestamp"))
        });
    }
}
