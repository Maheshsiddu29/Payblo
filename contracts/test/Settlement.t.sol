// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {ISettlerRegistry} from "../src/ISettlerRegistry.sol";
import {ISettlementVault} from "../src/ISettlementVault.sol";
import {PaybloTypes} from "../src/PaybloTypes.sol";
import {SettlerRegistry} from "../src/SettlerRegistry.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {FeeOnTransferToken, MockToken, ReenteringToken} from "./mocks/MockToken.sol";

/// @notice Shared deployment for settlement tests.
contract SettlementSetup is Test {
    uint256 internal constant MAX_DEBIT = 1_100_000;
    uint256 internal constant MAX_FEE = 50_000;
    uint256 internal constant MIN_INR = 8_000_000;
    uint256 internal constant PRINCIPAL = 1_000_000;
    uint256 internal constant FEE = 25_000;
    uint256 internal constant INR = 8_350_000;

    MockToken internal token;
    SettlerRegistry internal registry;
    SettlementVault internal vault;
    uint256 internal settlerKey = 0x511;
    uint256 internal attestorKey = 0xA77;
    uint256 internal nonce = 1;
    uint256 internal intentNonce = 1;
    address internal owner = makeAddr("owner");
    address internal coordinator = makeAddr("coordinator");
    address internal customer = makeAddr("customer");
    address internal settler;
    address internal attestor;

    /// @notice Deploys the token, registry, and vault and funds the customer and settler.
    function setUp() public virtual {
        settler = vm.addr(settlerKey);
        attestor = vm.addr(attestorKey);
        token = new MockToken();
        registry = new SettlerRegistry(address(token), owner);
        vault = new SettlementVault(address(token), address(registry), owner, coordinator, attestor);
        vm.prank(owner);
        registry.setVault(address(vault));
        token.mint(customer, 10_000_000);
        token.mint(settler, 10_000_000);
        vm.prank(customer);
        token.approve(address(vault), type(uint256).max);
        vm.prank(settler);
        token.approve(address(registry), type(uint256).max);
        vm.prank(settler);
        registry.registerAgent(keccak256("agent"), keccak256("settler.eth"), settler);
        vm.prank(settler);
        registry.depositBond(5_000_000);
        vm.prank(settler);
        registry.setActive(true);
        vm.prank(customer);
        vault.deposit(5_000_000);
    }

    /// @notice Builds a quote for an order.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param principal Principal in native token units.
    /// @param fee Fee in native token units.
    /// @return quote Quote signed by the sample settler.
    function _quote(bytes32 orderId, uint256 attempt, uint256 principal, uint256 fee)
        internal
        returns (PaybloTypes.Quote memory quote)
    {
        SettlementVault.Order memory order = vault.getOrder(orderId);
        quote = PaybloTypes.Quote({
            orderId: orderId,
            attempt: attempt,
            settler: settler,
            recipientCommitment: order.recipientCommitment,
            settlementAsset: address(token),
            principalUsdc: principal,
            feeUsdc: fee,
            amountInrPaise: INR,
            expiry: order.deadline,
            nonce: nonce
        });
        nonce += 1;
    }

    /// @notice Signs a digest with a test key.
    /// @param key Private key. This is a test key, not a production secret.
    /// @param digest EIP-712 digest.
    /// @return signature 65-byte signature.
    function _sign(uint256 key, bytes32 digest) internal pure returns (bytes memory signature) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        signature = abi.encodePacked(r, s, v);
    }

    /// @notice Creates a locked order for the sample customer.
    /// @return orderId New order id.
    function _create() internal returns (bytes32 orderId) {
        PaybloTypes.PayoutIntent memory intent = PaybloTypes.PayoutIntent({
            intentId: keccak256(abi.encode("intent", intentNonce++)),
            owner: customer,
            recipientCommitment: keccak256("commitment"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        vm.prank(customer);
        orderId = vault.createAndLockOrder(intent);
    }

    /// @notice Assigns the sample quote.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @return quote Assigned quote.
    function _assign(bytes32 orderId, uint256 attempt) internal returns (PaybloTypes.Quote memory quote) {
        quote = _quote(orderId, attempt, PRINCIPAL, FEE);
        bytes memory signature = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vault.assignQuote(quote, signature);
    }

    /// @notice Moves an assigned order to PAYING.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param providerRefHash Provider-scoped reference.
    function _pay(bytes32 orderId, uint256 attempt, bytes32 providerRefHash) internal {
        vm.prank(coordinator);
        vault.markPaymentInitiated(orderId, attempt, providerRefHash);
    }

    /// @notice Builds an attestation for a stored quote.
    /// @param quote Assigned quote.
    /// @param providerRefHash Provider hash bound on the order.
    /// @param status Terminal status.
    /// @return attestation Attestation fields.
    function _attestation(PaybloTypes.Quote memory quote, bytes32 providerRefHash, PaybloTypes.AttestationStatus status)
        internal
        view
        returns (PaybloTypes.PayoutAttestation memory attestation)
    {
        attestation = PaybloTypes.PayoutAttestation({
            orderId: quote.orderId,
            attempt: quote.attempt,
            settler: quote.settler,
            recipientCommitment: quote.recipientCommitment,
            settlementAsset: quote.settlementAsset,
            principalUsdc: quote.principalUsdc,
            feeUsdc: quote.feeUsdc,
            amountInrPaise: quote.amountInrPaise,
            providerRefHash: providerRefHash,
            status: status,
            timestamp: block.timestamp
        });
    }
}

/// @notice Behavioral tests for deposits, bonds, quotes, and settlement.
contract SettlementTest is SettlementSetup {
    bytes32 internal providerRef = keccak256("cashfree-ref");

    /// @notice A deposit credits the received amount and a zero amount is rejected.
    function test_depositCreditsTheTokenBalance() public {
        uint256 before = vault.availableBalance(customer);
        vm.prank(customer);
        vault.deposit(100);
        assertEq(vault.availableBalance(customer), before + 100);
        assertEq(token.balanceOf(address(vault)), vault.customerLiability());
        vm.prank(customer);
        vm.expectRevert(SettlementVault.ZeroAmount.selector);
        vault.deposit(0);
    }

    /// @notice A deposit larger than the token balance reverts.
    function test_depositRevertsWhenTheTokenBalanceIsInsufficient() public {
        address poor = makeAddr("poor");
        vm.prank(poor);
        token.approve(address(vault), 1);
        vm.prank(poor);
        vm.expectRevert();
        vault.deposit(1);
    }

    /// @notice A fee-on-transfer token is rejected.
    function test_feeOnTransferDepositIsRejected() public {
        FeeOnTransferToken feeToken = new FeeOnTransferToken();
        SettlerRegistry feeRegistry = new SettlerRegistry(address(feeToken), owner);
        SettlementVault feeVault =
            new SettlementVault(address(feeToken), address(feeRegistry), owner, coordinator, attestor);
        vm.prank(owner);
        feeRegistry.setVault(address(feeVault));
        feeToken.mint(customer, 100);
        vm.prank(customer);
        feeToken.approve(address(feeVault), 100);
        vm.prank(customer);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.FeeOnTransfer.selector, 100, 99));
        feeVault.deposit(100);
    }

    /// @notice Withdrawal spends available funds and cannot spend a lock.
    function test_withdrawCannotSpendLockedFunds() public {
        bytes32 orderId = _create();
        uint256 tooMuch = 5_000_000 - MAX_DEBIT + 1;
        vm.prank(customer);
        vm.expectRevert(
            abi.encodeWithSelector(ISettlementVault.BudgetExceeded.selector, tooMuch, 5_000_000 - MAX_DEBIT)
        );
        vault.withdraw(tooMuch);
        vm.prank(customer);
        vault.cancelOrder(orderId);
        uint256 available = vault.availableBalance(customer);
        vm.prank(customer);
        vault.withdraw(available);
        assertEq(vault.availableBalance(customer), 0);
        assertEq(vault.lockedBalance(customer), 0);
        assertEq(token.balanceOf(address(vault)), 0);
    }

    /// @notice A zero intent id is rejected before any balance moves.
    function test_createAndLockOrderRejectsZeroIntentId() public {
        PaybloTypes.PayoutIntent memory intent = PaybloTypes.PayoutIntent({
            intentId: bytes32(0),
            owner: customer,
            recipientCommitment: keccak256("commitment"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        vm.prank(customer);
        vm.expectRevert(SettlementVault.ZeroIntentId.selector);
        vault.createAndLockOrder(intent);
    }

    /// @notice One intent id can create exactly one order for its owner, never two.
    function test_sameIntentCannotCreateTwoOrders() public {
        bytes32 intentId = keccak256("shared-intent");
        PaybloTypes.PayoutIntent memory intent = PaybloTypes.PayoutIntent({
            intentId: intentId,
            owner: customer,
            recipientCommitment: keccak256("commitment"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        vm.prank(customer);
        vault.createAndLockOrder(intent);
        assertTrue(vault.consumedIntent(customer, intentId));

        vm.prank(customer);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.IntentAlreadyConsumed.selector, customer, intentId));
        vault.createAndLockOrder(intent);
    }

    /// @notice Creating an order emits the exact intent-to-order link, not a guess.
    function test_createAndLockOrderEmitsIntentConsumed() public {
        bytes32 intentId = keccak256("linked-intent");
        PaybloTypes.PayoutIntent memory intent = PaybloTypes.PayoutIntent({
            intentId: intentId,
            owner: customer,
            recipientCommitment: keccak256("commitment"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        vm.recordLogs();
        vm.prank(customer);
        bytes32 orderId = vault.createAndLockOrder(intent);

        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 wantTopic = keccak256("IntentConsumed(bytes32,bytes32)");
        bool found = false;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] == wantTopic) {
                assertEq(logs[i].topics[1], intentId);
                assertEq(logs[i].topics[2], orderId);
                found = true;
            }
        }
        assertTrue(found, "IntentConsumed was not emitted");
    }

    /// @notice Two different owners may use the same intent id value without colliding.
    /// @dev Consumption is scoped per owner, matching the real intent ids our API issues,
    ///      which are random per customer and never need cross-owner uniqueness.
    function test_consumptionIsScopedPerOwnerNotGlobal() public {
        address otherOwner = makeAddr("otherOwner");
        token.mint(otherOwner, 10_000_000);
        vm.prank(otherOwner);
        token.approve(address(vault), type(uint256).max);
        vm.prank(otherOwner);
        vault.deposit(5_000_000);

        bytes32 sharedIntentId = keccak256("reused-across-owners");
        PaybloTypes.PayoutIntent memory first = PaybloTypes.PayoutIntent({
            intentId: sharedIntentId,
            owner: customer,
            recipientCommitment: keccak256("commitment-a"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        vm.prank(customer);
        vault.createAndLockOrder(first);

        PaybloTypes.PayoutIntent memory second = first;
        second.owner = otherOwner;
        second.recipientCommitment = keccak256("commitment-b");
        vm.prank(otherOwner);
        bytes32 otherOrderId = vault.createAndLockOrder(second);

        assertTrue(vault.consumedIntent(customer, sharedIntentId));
        assertTrue(vault.consumedIntent(otherOwner, sharedIntentId));
        assertEq(vault.getOrder(otherOrderId).owner, otherOwner);
    }

    /// @notice One owner, one debit ceiling, two distinct intents and recipients: two
    /// distinct orders. Proves intent binding does not collapse look-alike authorizations.
    function test_sameOwnerAndAmountDifferentRecipientsCreateDistinctOrders() public {
        PaybloTypes.PayoutIntent memory first = PaybloTypes.PayoutIntent({
            intentId: keccak256("recipient-a-intent"),
            owner: customer,
            recipientCommitment: keccak256("recipient-a"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });
        PaybloTypes.PayoutIntent memory second = PaybloTypes.PayoutIntent({
            intentId: keccak256("recipient-b-intent"),
            owner: customer,
            recipientCommitment: keccak256("recipient-b"),
            settlementAsset: address(token),
            maxDebitUsdc: MAX_DEBIT,
            maxFeeUsdc: MAX_FEE,
            minInrPaise: MIN_INR,
            riskPreference: PaybloTypes.RiskPreference.BALANCED,
            deadline: block.timestamp + 7 days
        });

        vm.prank(customer);
        bytes32 firstOrderId = vault.createAndLockOrder(first);
        vm.prank(customer);
        bytes32 secondOrderId = vault.createAndLockOrder(second);

        assertTrue(firstOrderId != secondOrderId);
        assertEq(vault.getOrder(firstOrderId).recipientCommitment, keccak256("recipient-a"));
        assertEq(vault.getOrder(secondOrderId).recipientCommitment, keccak256("recipient-b"));
    }

    /// @notice The owner cannot withdraw a customer's available balance.
    function test_ownerCannotWithdrawCustomerFunds() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.BudgetExceeded.selector, 1, 0));
        vault.withdraw(1);
    }

    /// @notice Registration, deposit, reserve, and release keep bond inside the token balance.
    function test_settlerBondReserveAndRelease() public {
        assertEq(registry.totalBondOf(settler), 5_000_000);
        assertEq(registry.availableBond(settler), 5_000_000);
        bytes32 orderId = _create();
        _assign(orderId, 1);
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
        assertEq(registry.availableBond(settler), 5_000_000 - PRINCIPAL);
        vm.prank(coordinator);
        vault.invalidateAssignment(orderId);
        assertEq(registry.reservedBondOf(settler), 0);
        assertEq(token.balanceOf(address(registry)), registry.totalRecordedBond());
    }

    /// @notice Reserved bond cannot be withdrawn, and a second release reverts.
    function test_reservedBondCannotBeWithdrawnOrReleasedTwice() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        vm.prank(settler);
        vm.expectRevert(
            abi.encodeWithSelector(ISettlerRegistry.BondExceeded.selector, 5_000_000 - PRINCIPAL, 5_000_000)
        );
        registry.withdrawBond(5_000_000);
        vm.prank(address(vault));
        registry.releaseBond(orderId, 1);
        vm.prank(address(vault));
        vm.expectRevert(abi.encodeWithSelector(SettlerRegistry.ReservationMissing.selector, orderId, 1));
        registry.releaseBond(orderId, 1);
    }

    /// @notice A direct reserve from outside the vault reverts.
    function test_reserveBondRejectsUnauthorizedCaller() public {
        vm.prank(settler);
        vm.expectRevert(abi.encodeWithSelector(SettlerRegistry.UnauthorizedVault.selector, settler));
        registry.reserveBond(settler, keccak256("order"), 1, 1);
    }

    /// @notice An inactive settler cannot take a new assignment.
    function test_inactiveSettlerCannotBeAssigned() public {
        vm.prank(settler);
        registry.setActive(false);
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, FEE);
        bytes memory prepared1 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlerRegistry.SettlerInactive.selector, settler));
        vault.assignQuote(quote, prepared1);
        vm.prank(settler);
        registry.setActive(true);
    }

    /// @notice A valid quote is accepted and reserves principal, not a custom bond.
    function test_validQuoteReservesPrincipal() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.ASSIGNED));
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
    }

    /// @notice A signature from another key is rejected.
    function test_quoteRejectsTheWrongSigner() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, FEE);
        uint256 otherKey = 0x1234;
        bytes memory prepared2 = _sign(otherKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert();
        vault.assignQuote(quote, prepared2);
    }

    /// @notice A digest from another chain id does not authorize the quote.
    function test_quoteRejectsADifferentChain() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, FEE);
        vm.chainId(1);
        bytes memory signature = _sign(settlerKey, vault.hashQuote(quote));
        vm.chainId(31337);
        vm.prank(coordinator);
        vm.expectRevert();
        vault.assignQuote(quote, signature);
    }

    /// @notice A quote for another order is rejected.
    function test_quoteRejectsTheWrongOrder() public {
        bytes32 orderId = _create();
        bytes32 other = _create();
        PaybloTypes.Quote memory quote = _quote(other, 1, PRINCIPAL, FEE);
        bytes memory prepared3 = _sign(settlerKey, vault.hashQuote(quote));
        quote.orderId = orderId;
        vm.prank(coordinator);
        vm.expectRevert();
        vault.assignQuote(quote, prepared3);
    }

    /// @notice Attempt 2 cannot be the first assignment.
    function test_quoteRejectsTheWrongAttempt() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 2, PRINCIPAL, FEE);
        bytes memory prepared4 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.AttemptNotIncreasing.selector, 0, 2));
        vault.assignQuote(quote, prepared4);
    }

    /// @notice The recipient commitment and asset must match the order.
    function test_quoteRejectsWrongCommitmentOrAsset() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, FEE);
        quote.recipientCommitment = keccak256("other");
        bytes memory prepared5 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(SettlementVault.CommitmentMismatch.selector);
        vault.assignQuote(quote, prepared5);

        quote = _quote(orderId, 1, PRINCIPAL, FEE);
        quote.settlementAsset = makeAddr("other-token");
        bytes memory prepared6 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(SettlementVault.AssetMismatch.selector);
        vault.assignQuote(quote, prepared6);
    }

    /// @notice An expired quote is rejected.
    function test_quoteRejectsExpiry() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, FEE);
        quote.expiry = block.timestamp - 1;
        bytes memory prepared7 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.Expired.selector, orderId));
        vault.assignQuote(quote, prepared7);
    }

    /// @notice Fee and debit ceilings and the INR minimum are enforced.
    function test_quoteRejectsBudgetAndMinimumBreaches() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, PRINCIPAL, MAX_FEE + 1);
        bytes memory prepared8 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.FeeExceeded.selector, MAX_FEE + 1, MAX_FEE));
        vault.assignQuote(quote, prepared8);

        quote = _quote(orderId, 1, MAX_DEBIT, 1);
        bytes memory prepared9 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.BudgetExceeded.selector, MAX_DEBIT + 1, MAX_DEBIT));
        vault.assignQuote(quote, prepared9);

        quote = _quote(orderId, 1, PRINCIPAL, FEE);
        quote.amountInrPaise = MIN_INR - 1;
        bytes memory prepared10 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.BelowMinimum.selector, MIN_INR - 1, MIN_INR));
        vault.assignQuote(quote, prepared10);
    }

    /// @notice The same settler nonce cannot assign twice.
    function test_quoteRejectsAReplayedNonce() public {
        bytes32 first = _create();
        PaybloTypes.Quote memory quote = _quote(first, 1, PRINCIPAL, FEE);
        bytes memory signature = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vault.assignQuote(quote, signature);
        bytes32 second = _create();
        quote.orderId = second;
        quote.recipientCommitment = vault.getOrder(second).recipientCommitment;
        bytes memory prepared11 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.NonceUsed.selector, settler, quote.nonce));
        vault.assignQuote(quote, prepared11);
    }

    /// @notice A full success pays principal and fee once and returns the unused authorization.
    function test_successfulSettlementPaysPrincipalAndFee() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        uint256 settlerBefore = token.balanceOf(settler);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        vault.releaseAfterSuccess(attestation, _sign(attestorKey, vault.hashAttestation(attestation)));
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.SETTLED));
        assertEq(token.balanceOf(settler), settlerBefore + PRINCIPAL + FEE);
        assertEq(vault.earnedFees(settler), FEE);
        assertEq(vault.outstandingExposure(settler), 0);
        assertEq(registry.reservedBondOf(settler), 0);
        assertEq(vault.availableBalance(customer), 5_000_000 - MAX_DEBIT + (MAX_DEBIT - PRINCIPAL - FEE));
        assertEq(vault.lockedBalance(customer), 0);
        assertEq(token.balanceOf(address(vault)), vault.customerLiability());
    }

    /// @notice A verified failure can be followed by another settler attempt.
    function test_failureThenAssignsTheNextAttempt() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory first = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        PaybloTypes.PayoutAttestation memory failure =
            _attestation(first, providerRef, PaybloTypes.AttestationStatus.FINAL_FAILURE);
        vault.recordTerminalFailure(failure, _sign(attestorKey, vault.hashAttestation(failure)));
        assertEq(vault.lockedBalance(customer), MAX_DEBIT);
        assertEq(registry.reservedBondOf(settler), 0);
        vm.prank(customer);
        vault.reopenOrder(orderId);
        _assign(orderId, 2);
        assertEq(vault.getOrder(orderId).attempt, 2);
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
    }

    /// @notice PAYING and RECONCILING cannot be reassigned or cancelled.
    function test_pendingPaymentCannotBeReroutedOrCancelled() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.prank(customer);
        vm.expectRevert();
        vault.cancelOrder(orderId);
        vm.prank(coordinator);
        vault.markReconciling(orderId);
        uint256 locked = vault.lockedBalance(customer);
        uint256 reserved = registry.reservedBondOf(settler);
        uint256 exposure = vault.outstandingExposure(settler);
        assertEq(locked, MAX_DEBIT);
        assertEq(reserved, PRINCIPAL);
        assertEq(exposure, PRINCIPAL);
        vm.prank(customer);
        vm.expectRevert();
        vault.cancelOrder(orderId);
        PaybloTypes.Quote memory again = _quote(orderId, 2, PRINCIPAL, FEE);
        bytes memory prepared12 = _sign(settlerKey, vault.hashQuote(again));
        vm.prank(coordinator);
        vm.expectRevert();
        vault.assignQuote(again, prepared12);
    }

    /// @notice A success remains valid after the deadline once payment has started.
    function test_lateSuccessStillSettles() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.warp(vault.getOrder(orderId).deadline + 1);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        vault.releaseAfterSuccess(attestation, _sign(attestorKey, vault.hashAttestation(attestation)));
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.SETTLED));
    }

    /// @notice An attestation for the previous attempt cannot settle the current one.
    function test_earlierAttemptProofIsRejected() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory first = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        PaybloTypes.PayoutAttestation memory failure =
            _attestation(first, providerRef, PaybloTypes.AttestationStatus.FINAL_FAILURE);
        vault.recordTerminalFailure(failure, _sign(attestorKey, vault.hashAttestation(failure)));
        vm.prank(customer);
        vault.reopenOrder(orderId);
        _assign(orderId, 2);
        bytes32 secondRef = keccak256("second");
        _pay(orderId, 2, secondRef);
        PaybloTypes.PayoutAttestation memory stale =
            _attestation(first, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        bytes memory staleSignature = _sign(attestorKey, vault.hashAttestation(stale));
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.AttemptNotIncreasing.selector, 2, 1));
        vault.releaseAfterSuccess(stale, staleSignature);
    }

    /// @notice The settler and a stranger cannot attest, and the fields must match.
    function test_attestationRejectsTheWrongSignerAmountRecipientAndProvider() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        bytes memory settlerSignature = _sign(settlerKey, vault.hashAttestation(attestation));
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.SettlerCannotAttest.selector, settler));
        vault.releaseAfterSuccess(attestation, settlerSignature);

        bytes memory strangerSignature = _sign(0x999, vault.hashAttestation(attestation));
        vm.expectRevert();
        vault.releaseAfterSuccess(attestation, strangerSignature);

        attestation.principalUsdc = PRINCIPAL - 1;
        bytes memory wrongAmount = _sign(attestorKey, vault.hashAttestation(attestation));
        vm.expectRevert(SettlementVault.AttestationMismatch.selector);
        vault.releaseAfterSuccess(attestation, wrongAmount);

        attestation.principalUsdc = PRINCIPAL;
        attestation.recipientCommitment = keccak256("nope");
        bytes memory wrongRecipient = _sign(attestorKey, vault.hashAttestation(attestation));
        vm.expectRevert(SettlementVault.AttestationMismatch.selector);
        vault.releaseAfterSuccess(attestation, wrongRecipient);

        attestation.recipientCommitment = quote.recipientCommitment;
        attestation.providerRefHash = keccak256("other-ref");
        bytes memory wrongProvider = _sign(attestorKey, vault.hashAttestation(attestation));
        vm.expectRevert(
            abi.encodeWithSelector(SettlementVault.ProviderMismatch.selector, keccak256("other-ref"), providerRef)
        );
        vault.releaseAfterSuccess(attestation, wrongProvider);
    }

    /// @notice Settlement, refund, and provider references cannot be repeated.
    function test_duplicateSettlementRefundAndProviderReferenceRevert() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        bytes memory signature = _sign(attestorKey, vault.hashAttestation(attestation));
        vault.releaseAfterSuccess(attestation, signature);
        vm.expectRevert();
        vault.releaseAfterSuccess(attestation, signature);

        bytes32 cancelled = _create();
        vm.prank(customer);
        vault.cancelOrder(cancelled);
        vm.prank(customer);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.TerminalOrder.selector, cancelled));
        vault.cancelOrder(cancelled);

        bytes32 other = _create();
        _assign(other, 1);
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlementVault.DuplicateProviderRef.selector, providerRef));
        vault.markPaymentInitiated(other, 1, providerRef);
    }

    /// @notice A token callback cannot reenter deposit.
    function test_reentrancyDuringDepositReverts() public {
        ReenteringToken evil = new ReenteringToken();
        SettlerRegistry evilRegistry = new SettlerRegistry(address(evil), owner);
        SettlementVault evilVault =
            new SettlementVault(address(evil), address(evilRegistry), owner, coordinator, attestor);
        vm.prank(owner);
        evilRegistry.setVault(address(evilVault));
        evil.setVault(address(evilVault));
        evil.mint(customer, 10);
        vm.prank(customer);
        evil.approve(address(evilVault), 10);
        vm.prank(customer);
        vm.expectRevert();
        evilVault.deposit(5);
        assertEq(evilVault.availableBalance(customer), 0);
    }

    /// @notice Pause blocks a new deposit and still allows settlement.
    function test_pauseBlocksNewCommitmentsAndAllowsSettlement() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.prank(owner);
        vault.pause();
        vm.prank(customer);
        vm.expectRevert();
        vault.deposit(1);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        vault.releaseAfterSuccess(attestation, _sign(attestorKey, vault.hashAttestation(attestation)));
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.SETTLED));
    }

    /// @notice Two orders can reserve one bond, and a third that no longer fits is rejected.
    function test_concurrentOrdersShareOneBondBalance() public {
        vm.prank(settler);
        registry.withdrawBond(5_000_000 - 2 * PRINCIPAL);
        bytes32 first = _create();
        bytes32 second = _create();
        _assign(first, 1);
        _assign(second, 1);
        assertEq(registry.reservedBondOf(settler), 2 * PRINCIPAL);
        bytes32 third = _create();
        PaybloTypes.Quote memory quote = _quote(third, 1, PRINCIPAL, FEE);
        bytes memory prepared13 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(ISettlerRegistry.BondExceeded.selector, 0, PRINCIPAL));
        vault.assignQuote(quote, prepared13);
    }

    /// @notice Deactivating a settler does not block settlement of an order already paying.
    function test_deactivationDoesNotBlockAnOpenPayment() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.prank(settler);
        registry.setActive(false);
        PaybloTypes.PayoutAttestation memory attestation =
            _attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS);
        vault.releaseAfterSuccess(attestation, _sign(attestorKey, vault.hashAttestation(attestation)));
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.SETTLED));
    }

    /// @notice Principal inside the debit ceiling can be assigned.
    /// @param principal Candidate principal, bounded to the authorization.
    function testFuzz_principalWithinDebitReservesThatAmount(uint256 principal) public {
        principal = bound(principal, 1, MAX_DEBIT - FEE);
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _quote(orderId, 1, principal, FEE);
        bytes memory prepared14 = _sign(settlerKey, vault.hashQuote(quote));
        vm.prank(coordinator);
        vault.assignQuote(quote, prepared14);
        assertEq(registry.reservedBondOf(settler), principal);
    }

    /// @notice An expired assignment can release its bond, and that attempt cannot then pay.
    function test_expiredAssignmentReleasesBondAndCannotPay() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        vm.warp(vault.getOrder(orderId).deadline + 1);
        vm.prank(coordinator);
        vm.expectRevert(abi.encodeWithSelector(SettlementVault.Expired.selector, orderId));
        vault.markPaymentInitiated(orderId, 1, providerRef);
        vm.prank(coordinator);
        vault.invalidateAssignment(orderId);
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.LOCKED));
        assertEq(registry.reservedBondOf(settler), 0);
        assertEq(vault.lockedBalance(customer), MAX_DEBIT);
        vm.prank(coordinator);
        vm.expectRevert(
            abi.encodeWithSelector(
                ISettlementVault.InvalidTransition.selector,
                PaybloTypes.OrderState.LOCKED,
                PaybloTypes.OrderState.PAYING
            )
        );
        vault.markPaymentInitiated(orderId, 1, providerRef);
        vm.prank(customer);
        vault.cancelOrder(orderId);
        assertEq(vault.lockedBalance(customer), 0);
        assertEq(vault.availableBalance(customer), 5_000_000);
    }

    /// @notice Payment and invalidation cannot both succeed for one attempt.
    function test_paymentAndInvalidationAreMutuallyExclusive() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.prank(coordinator);
        vm.expectRevert(
            abi.encodeWithSelector(
                ISettlementVault.InvalidTransition.selector,
                PaybloTypes.OrderState.PAYING,
                PaybloTypes.OrderState.LOCKED
            )
        );
        vault.invalidateAssignment(orderId);
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
        assertEq(vault.outstandingExposure(settler), PRINCIPAL);
    }

    /// @notice The owner cannot point an existing reservation at a different vault.
    function test_ownerCannotReplaceTheAuthorizedVault() public {
        bytes32 orderId = _create();
        _assign(orderId, 1);
        SettlementVault replacement =
            new SettlementVault(address(token), address(registry), owner, coordinator, attestor);
        vm.prank(owner);
        vm.expectRevert(SettlerRegistry.VaultAlreadySet.selector);
        registry.setVault(address(replacement));
        vm.prank(address(replacement));
        vm.expectRevert(abi.encodeWithSelector(SettlerRegistry.UnauthorizedVault.selector, address(replacement)));
        registry.releaseBond(orderId, 1);
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
        vm.prank(coordinator);
        vault.invalidateAssignment(orderId);
        assertEq(registry.reservedBondOf(settler), 0);
    }

    /// @notice Role updates cannot make the coordinator and attestor the same account.
    function test_roleUpdatesKeepCoordinatorAndAttestorDistinct() public {
        vm.prank(owner);
        vm.expectRevert(SettlementVault.RolesNotDistinct.selector);
        vault.setCoordinator(attestor);
        vm.prank(owner);
        vm.expectRevert(SettlementVault.RolesNotDistinct.selector);
        vault.setAttestor(coordinator);
        address nextCoordinator = makeAddr("next-coordinator");
        vm.prank(owner);
        vault.setCoordinator(nextCoordinator);
        vm.prank(owner);
        vm.expectRevert(SettlementVault.RolesNotDistinct.selector);
        vault.setAttestor(nextCoordinator);
        assertEq(vault.coordinator(), nextCoordinator);
        assertTrue(vault.coordinator() != vault.attestor());
    }

    /// @notice Pause and deactivation still allow reconciliation and settlement.
    function test_reconciliationSurvivesPauseAndDeactivation() public {
        bytes32 orderId = _create();
        PaybloTypes.Quote memory quote = _assign(orderId, 1);
        _pay(orderId, 1, providerRef);
        vm.prank(owner);
        vault.pause();
        vm.prank(settler);
        registry.setActive(false);
        vm.prank(coordinator);
        vault.markReconciling(orderId);
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.RECONCILING));
        assertEq(vault.lockedBalance(customer), MAX_DEBIT);
        assertEq(registry.reservedBondOf(settler), PRINCIPAL);
        assertEq(vault.outstandingExposure(settler), PRINCIPAL);
        bytes memory signature = _sign(
            attestorKey, vault.hashAttestation(_attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS))
        );
        vault.releaseAfterSuccess(_attestation(quote, providerRef, PaybloTypes.AttestationStatus.SUCCESS), signature);
        assertEq(uint8(vault.getOrder(orderId).state), uint8(PaybloTypes.OrderState.SETTLED));
        assertEq(registry.reservedBondOf(settler), 0);
    }
}
