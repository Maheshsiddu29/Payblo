// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISettlerRegistry} from "./ISettlerRegistry.sol";
import {ISettlementVault} from "./ISettlementVault.sol";
import {PaybloEIP712} from "./PaybloEIP712.sol";
import {PaybloTypes} from "./PaybloTypes.sol";

/// @title SettlementVault
/// @notice Holds customer settlement funds and runs the order lifecycle.
/// @dev Bond stays in the registry. This contract has no admin withdrawal of customer
///      funds and no upgrade proxy. Pausing blocks new deposits, orders, assignments,
///      and payment initiation. Reconciliation, settlement, failure, cancel, and
///      withdrawal of available funds stay open.
contract SettlementVault is ISettlementVault, PaybloEIP712, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice One customer order. Amounts are native token units or paise.
    /// @param owner Customer who locked the authorization.
    /// @param recipientCommitment Commitment stored at creation. The raw recipient is absent.
    /// @param maxDebitUsdc Locked authorization.
    /// @param maxFeeUsdc Maximum service fee.
    /// @param minInrPaise Minimum recipient amount in paise.
    /// @param deadline Unix time after which a new attempt cannot start.
    /// @param state Current lifecycle state.
    /// @param attempt Current attempt. Zero before the first assignment.
    /// @param settler Settler assigned to the current attempt, or zero.
    /// @param providerRefHash Provider-scoped reference bound before the external payout.
    /// @param quoteExpiry Expiry of the assigned quote, checked again before PAYING.
    /// @param failureVerified True after a verified FINAL_FAILURE for the current attempt.
    struct Order {
        address owner;
        bytes32 recipientCommitment;
        uint256 maxDebitUsdc;
        uint256 maxFeeUsdc;
        uint256 minInrPaise;
        uint256 deadline;
        PaybloTypes.OrderState state;
        uint256 attempt;
        address settler;
        bytes32 providerRefHash;
        uint256 quoteExpiry;
        bool failureVerified;
    }

    /// @notice The only token this vault accepts.
    IERC20 public immutable settlementToken;

    /// @notice Registry that holds settler bonds in the same token.
    ISettlerRegistry public immutable registry;

    /// @notice Account that may assign quotes and move orders toward payment.
    address public coordinator;

    /// @notice Account whose signature can attest a terminal payout. Distinct from the coordinator.
    address public attestor;

    /// @notice Sum of customer available and locked balances, in native token units.
    uint256 public customerLiability;

    /// @notice Fees credited to settlers, in native token units. This is not a second token balance.
    mapping(address settler => uint256 earned) public earnedFees;

    /// @notice Principal currently in flight for a settler, in native token units.
    mapping(address settler => uint256 exposure) public outstandingExposure;

    mapping(address customer => uint256 available) public availableBalance;
    mapping(address customer => uint256 locked) public lockedBalance;
    mapping(bytes32 orderId => Order) private _orders;
    mapping(bytes32 orderId => mapping(uint256 attempt => PaybloTypes.Quote)) private _quotes;
    mapping(address settler => mapping(uint256 nonce => bool used)) public usedNonce;
    mapping(bytes32 providerRefHash => bool used) public usedProviderRef;

    /// @notice Intent ids already consumed into an order, scoped per owner.
    /// @dev An intent id is unique to the owner who authorized it, so two owners cannot
    ///      collide on the same value. This is the exact on-chain link between an intent
    ///      and the order it created; off-chain code must read it from IntentConsumed
    ///      rather than guess it from owner and amount.
    mapping(address owner => mapping(bytes32 intentId => bool consumed)) public consumedIntent;

    uint256 private _orderNonce;

    /// @notice An address argument was zero.
    error ZeroAddress();

    /// @notice A token amount was zero.
    error ZeroAmount();

    /// @notice The order id is not in this vault.
    /// @param orderId Missing id.
    error UnknownOrder(bytes32 orderId);

    /// @notice A deadline or quote expiry has passed for a new attempt or payment start.
    /// @param orderId Order being rejected.
    error Expired(bytes32 orderId);

    /// @notice The quote commitment does not match the order.
    error CommitmentMismatch();

    /// @notice An intent id was zero.
    error ZeroIntentId();

    /// @notice This owner already consumed this intent id into an order.
    /// @param owner Customer who owns the intent.
    /// @param intentId Rejected intent id.
    error IntentAlreadyConsumed(address owner, bytes32 intentId);

    /// @notice The quote token is not this vault's settlement token.
    error AssetMismatch();

    /// @notice The settler nonce was already consumed.
    /// @param settler Settler account.
    /// @param nonce Rejected nonce.
    error NonceUsed(address settler, uint256 nonce);

    /// @notice The recovered signer is not the expected account.
    /// @param signer Address recovered from the signature.
    error InvalidSigner(address signer);

    /// @notice The caller is not the customer who owns the order or balance.
    /// @param caller Account that sent the transaction.
    error NotOwner(address caller);

    /// @notice The attestation fields do not match the stored quote.
    error AttestationMismatch();

    /// @notice The caller is not the coordinator.
    /// @param caller Account that sent the transaction.
    error UnauthorizedCoordinator(address caller);

    /// @notice The attestation provider hash is not the one bound at PAYING.
    /// @param provided Hash on the attestation.
    /// @param stored Hash stored on the order.
    error ProviderMismatch(bytes32 provided, bytes32 stored);

    /// @notice The attestation status is not the one this function accepts.
    error WrongStatus();

    /// @notice This attempt already has a terminal attestation.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    error AttemptClosed(bytes32 orderId, uint256 attempt);

    /// @notice The token balance did not change by the requested amount.
    /// @param expected Requested native token units.
    /// @param actual Observed balance change.
    error FeeOnTransfer(uint256 expected, uint256 actual);

    /// @notice The coordinator and attestor must be different accounts.
    error RolesNotDistinct();

    /// @notice The registry bond token is not this vault's settlement token.
    error BondTokenMismatch();

    /// @notice Customer funds were deposited.
    /// @param customer Depositor.
    /// @param amountUsdc Native token units credited.
    event Deposited(address indexed customer, uint256 amountUsdc);

    /// @notice Available funds were withdrawn.
    /// @param customer Recipient.
    /// @param amountUsdc Native token units sent.
    event Withdrawn(address indexed customer, uint256 amountUsdc);

    /// @notice An order was created and its authorization was locked.
    /// @param orderId New order id.
    /// @param owner Customer.
    /// @param maxDebitUsdc Locked native token units.
    event OrderCreated(bytes32 indexed orderId, address indexed owner, uint256 maxDebitUsdc);

    /// @notice An intent id was consumed into a new order. The exact, non-heuristic link.
    /// @param intentId Intent id from the customer's authorization.
    /// @param orderId Order it created.
    event IntentConsumed(bytes32 indexed intentId, bytes32 indexed orderId);

    /// @notice A quote was assigned and principal was reserved as bond.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param settler Settler account.
    /// @param principalUsdc Reserved bond and reimbursement, in native token units.
    event QuoteAssigned(bytes32 indexed orderId, uint256 attempt, address indexed settler, uint256 principalUsdc);

    /// @notice An assignment was cleared before payment started.
    /// @param orderId Order id.
    /// @param attempt Attempt that stays consumed.
    event AssignmentInvalidated(bytes32 indexed orderId, uint256 attempt);

    /// @notice The provider reference was bound and the order entered PAYING.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param providerRefHash Stored provider-scoped hash.
    event PaymentInitiated(bytes32 indexed orderId, uint256 attempt, bytes32 providerRefHash);

    /// @notice The order entered RECONCILING. Funds and bond stay in place.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    event ReconciliationStarted(bytes32 indexed orderId, uint256 attempt);

    /// @notice A verified success released principal, fee, and unused authorization.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param principalUsdc Reimbursement sent to the settler.
    /// @param feeUsdc Fee sent to the settler and added to earned fees.
    /// @param unusedUsdc Authorization returned to the customer's available balance.
    event Settled(bytes32 indexed orderId, uint256 attempt, uint256 principalUsdc, uint256 feeUsdc, uint256 unusedUsdc);

    /// @notice A verified final failure released bond and exposure. Customer funds stay locked.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    event FinalFailureRecorded(bytes32 indexed orderId, uint256 attempt);

    /// @notice A verified failure was returned to LOCKED.
    /// @param orderId Order id.
    /// @param attempt Attempt that stays consumed.
    event OrderReopened(bytes32 indexed orderId, uint256 attempt);

    /// @notice Locked funds were returned to available balance.
    /// @param orderId Order id.
    /// @param amountUsdc Native token units unlocked.
    event OrderCancelled(bytes32 indexed orderId, uint256 amountUsdc);

    /// @notice The coordinator was changed.
    /// @param coordinator New coordinator.
    event CoordinatorUpdated(address indexed coordinator);

    /// @notice The attestor was changed.
    /// @param attestor New attestor.
    event AttestorUpdated(address indexed attestor);

    /// @notice Sets the token, registry, owner, coordinator, and attestor.
    /// @dev Reverts if the registry bond token differs from settlementToken_.
    ///      Coordinator and attestor must be non-zero and distinct.
    /// @param settlementToken_ Only token the vault accepts.
    /// @param registry_ Settler bond registry using that same token.
    /// @param owner_ Administrator. Cannot withdraw customer balances.
    /// @param coordinator_ Account that assigns quotes and starts payment.
    /// @param attestor_ Account that signs terminal attestations.
    constructor(address settlementToken_, address registry_, address owner_, address coordinator_, address attestor_)
        PaybloEIP712()
        Ownable(owner_)
    {
        if (
            settlementToken_ == address(0) || registry_ == address(0) || owner_ == address(0)
                || coordinator_ == address(0) || attestor_ == address(0)
        ) revert ZeroAddress();
        if (coordinator_ == attestor_) revert RolesNotDistinct();
        settlementToken = IERC20(settlementToken_);
        registry = ISettlerRegistry(registry_);
        if (address(ISettlerRegistryView(registry_).bondToken()) != settlementToken_) revert BondTokenMismatch();
        coordinator = coordinator_;
        attestor = attestor_;
        emit CoordinatorUpdated(coordinator_);
        emit AttestorUpdated(attestor_);
    }

    /// @notice Changes the coordinator.
    /// @dev Reverts if the new account is zero or equal to the attestor.
    /// @param coordinator_ New coordinator.
    function setCoordinator(address coordinator_) external onlyOwner {
        if (coordinator_ == address(0)) revert ZeroAddress();
        if (coordinator_ == attestor) revert RolesNotDistinct();
        coordinator = coordinator_;
        emit CoordinatorUpdated(coordinator_);
    }

    /// @notice Changes the attestor.
    /// @dev Reverts if the new account is zero or equal to the coordinator.
    /// @param attestor_ New attestor.
    function setAttestor(address attestor_) external onlyOwner {
        if (attestor_ == address(0)) revert ZeroAddress();
        if (attestor_ == coordinator) revert RolesNotDistinct();
        attestor = attestor_;
        emit AttestorUpdated(attestor_);
    }

    /// @notice Pauses new deposits, orders, assignments, and payment starts.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Clears the pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @inheritdoc ISettlementVault
    function deposit(uint256 amountUsdc) external nonReentrant whenNotPaused {
        if (amountUsdc == 0) revert ZeroAmount();
        uint256 received = _pull(msg.sender, amountUsdc);
        availableBalance[msg.sender] += received;
        customerLiability += received;
        emit Deposited(msg.sender, received);
    }

    /// @inheritdoc ISettlementVault
    function withdraw(uint256 amountUsdc) external nonReentrant {
        if (amountUsdc == 0) revert ZeroAmount();
        if (availableBalance[msg.sender] < amountUsdc) revert BudgetExceeded(amountUsdc, availableBalance[msg.sender]);
        availableBalance[msg.sender] -= amountUsdc;
        customerLiability -= amountUsdc;
        _push(msg.sender, amountUsdc);
        emit Withdrawn(msg.sender, amountUsdc);
    }

    /// @inheritdoc ISettlementVault
    function createAndLockOrder(PaybloTypes.PayoutIntent calldata intent)
        external
        nonReentrant
        whenNotPaused
        returns (bytes32 orderId)
    {
        if (intent.owner != msg.sender) revert NotOwner(msg.sender);
        if (intent.intentId == bytes32(0)) revert ZeroIntentId();
        if (consumedIntent[msg.sender][intent.intentId]) {
            revert IntentAlreadyConsumed(msg.sender, intent.intentId);
        }
        if (intent.settlementAsset != address(settlementToken)) revert AssetMismatch();
        if (intent.recipientCommitment == bytes32(0)) revert CommitmentMismatch();
        if (intent.maxDebitUsdc == 0) revert BudgetExceeded(0, 0);
        if (intent.minInrPaise == 0) revert BelowMinimum(0, 0);
        if (intent.deadline <= block.timestamp) revert Expired(bytes32(0));
        if (availableBalance[msg.sender] < intent.maxDebitUsdc) {
            revert BudgetExceeded(intent.maxDebitUsdc, availableBalance[msg.sender]);
        }
        consumedIntent[msg.sender][intent.intentId] = true;
        availableBalance[msg.sender] -= intent.maxDebitUsdc;
        lockedBalance[msg.sender] += intent.maxDebitUsdc;
        _orderNonce += 1;
        orderId = keccak256(abi.encode("Payblo.Order.v1", address(this), _orderNonce));
        _orders[orderId] = Order({
            owner: msg.sender,
            recipientCommitment: intent.recipientCommitment,
            maxDebitUsdc: intent.maxDebitUsdc,
            maxFeeUsdc: intent.maxFeeUsdc,
            minInrPaise: intent.minInrPaise,
            deadline: intent.deadline,
            state: PaybloTypes.OrderState.LOCKED,
            attempt: 0,
            settler: address(0),
            providerRefHash: bytes32(0),
            quoteExpiry: 0,
            failureVerified: false
        });
        emit OrderCreated(orderId, msg.sender, intent.maxDebitUsdc);
        emit IntentConsumed(intent.intentId, orderId);
    }

    /// @inheritdoc ISettlementVault
    function assignQuote(PaybloTypes.Quote calldata quote, bytes calldata signature)
        external
        nonReentrant
        whenNotPaused
    {
        if (msg.sender != coordinator) revert UnauthorizedCoordinator(msg.sender);
        Order storage order = _requireOrder(quote.orderId);
        if (order.state != PaybloTypes.OrderState.LOCKED) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.ASSIGNED);
        }
        if (quote.attempt != order.attempt + 1) revert AttemptNotIncreasing(order.attempt, quote.attempt);
        if (quote.recipientCommitment != order.recipientCommitment) revert CommitmentMismatch();
        if (quote.settlementAsset != address(settlementToken)) revert AssetMismatch();
        if (quote.expiry > order.deadline || block.timestamp > quote.expiry || block.timestamp > order.deadline) {
            revert Expired(quote.orderId);
        }
        if (quote.principalUsdc == 0) revert BudgetExceeded(quote.feeUsdc, order.maxDebitUsdc);
        uint256 debit = quote.principalUsdc + quote.feeUsdc;
        if (debit > order.maxDebitUsdc) revert BudgetExceeded(debit, order.maxDebitUsdc);
        if (quote.feeUsdc > order.maxFeeUsdc) revert FeeExceeded(quote.feeUsdc, order.maxFeeUsdc);
        if (quote.amountInrPaise == 0 || quote.amountInrPaise < order.minInrPaise) {
            revert BelowMinimum(quote.amountInrPaise, order.minInrPaise);
        }
        if (usedNonce[quote.settler][quote.nonce]) revert NonceUsed(quote.settler, quote.nonce);
        address signer = ECDSA.recover(hashQuote(quote), signature);
        if (signer != quote.settler) revert InvalidSigner(signer);

        usedNonce[quote.settler][quote.nonce] = true;
        order.state = PaybloTypes.OrderState.ASSIGNED;
        order.attempt = quote.attempt;
        order.settler = quote.settler;
        order.providerRefHash = bytes32(0);
        order.quoteExpiry = quote.expiry;
        order.failureVerified = false;
        _quotes[quote.orderId][quote.attempt] = quote;
        registry.reserveBond(quote.settler, quote.orderId, quote.attempt, quote.principalUsdc);
        emit QuoteAssigned(quote.orderId, quote.attempt, quote.settler, quote.principalUsdc);
    }

    /// @inheritdoc ISettlementVault
    function invalidateAssignment(bytes32 orderId) external nonReentrant {
        if (msg.sender != coordinator) revert UnauthorizedCoordinator(msg.sender);
        Order storage order = _requireOrder(orderId);
        if (order.state != PaybloTypes.OrderState.ASSIGNED) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.LOCKED);
        }
        uint256 attempt = order.attempt;
        registry.releaseBond(orderId, attempt);
        order.state = PaybloTypes.OrderState.LOCKED;
        order.settler = address(0);
        order.quoteExpiry = 0;
        emit AssignmentInvalidated(orderId, attempt);
    }

    /// @inheritdoc ISettlementVault
    function markPaymentInitiated(bytes32 orderId, uint256 attempt, bytes32 providerRefHash)
        external
        nonReentrant
        whenNotPaused
    {
        if (msg.sender != coordinator) revert UnauthorizedCoordinator(msg.sender);
        Order storage order = _requireOrder(orderId);
        if (order.state != PaybloTypes.OrderState.ASSIGNED) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.PAYING);
        }
        if (attempt != order.attempt) revert AttemptNotIncreasing(order.attempt, attempt);
        if (block.timestamp > order.deadline || block.timestamp > order.quoteExpiry) revert Expired(orderId);
        if (providerRefHash == bytes32(0) || usedProviderRef[providerRefHash]) {
            revert DuplicateProviderRef(providerRefHash);
        }
        usedProviderRef[providerRefHash] = true;
        order.providerRefHash = providerRefHash;
        order.state = PaybloTypes.OrderState.PAYING;
        outstandingExposure[order.settler] += _quotes[orderId][attempt].principalUsdc;
        emit PaymentInitiated(orderId, attempt, providerRefHash);
    }

    /// @inheritdoc ISettlementVault
    function markReconciling(bytes32 orderId) external nonReentrant {
        if (msg.sender != coordinator) revert UnauthorizedCoordinator(msg.sender);
        Order storage order = _requireOrder(orderId);
        if (order.state != PaybloTypes.OrderState.PAYING) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.RECONCILING);
        }
        order.state = PaybloTypes.OrderState.RECONCILING;
        emit ReconciliationStarted(orderId, order.attempt);
    }

    /// @inheritdoc ISettlementVault
    function releaseAfterSuccess(PaybloTypes.PayoutAttestation calldata attestation, bytes calldata signature)
        external
        nonReentrant
    {
        Order storage order = _checkAttestation(attestation, signature, PaybloTypes.AttestationStatus.SUCCESS);
        uint256 principal = attestation.principalUsdc;
        uint256 fee = attestation.feeUsdc;
        uint256 debit = principal + fee;
        uint256 unused = order.maxDebitUsdc - debit;
        address owner = order.owner;
        address settler = order.settler;
        order.state = PaybloTypes.OrderState.SETTLED;
        lockedBalance[owner] -= order.maxDebitUsdc;
        availableBalance[owner] += unused;
        customerLiability -= debit;
        outstandingExposure[settler] -= principal;
        earnedFees[settler] += fee;
        registry.releaseBond(attestation.orderId, attestation.attempt);
        _push(settler, debit);
        emit Settled(attestation.orderId, attestation.attempt, principal, fee, unused);
    }

    /// @inheritdoc ISettlementVault
    function recordTerminalFailure(PaybloTypes.PayoutAttestation calldata attestation, bytes calldata signature)
        external
        nonReentrant
    {
        Order storage order = _checkAttestation(attestation, signature, PaybloTypes.AttestationStatus.FINAL_FAILURE);
        address settler = order.settler;
        order.state = PaybloTypes.OrderState.FINAL_FAILED;
        order.failureVerified = true;
        outstandingExposure[settler] -= attestation.principalUsdc;
        registry.releaseBond(attestation.orderId, attestation.attempt);
        emit FinalFailureRecorded(attestation.orderId, attestation.attempt);
    }

    /// @inheritdoc ISettlementVault
    function reopenOrder(bytes32 orderId) external nonReentrant {
        Order storage order = _requireOrder(orderId);
        if (msg.sender != order.owner && msg.sender != coordinator) revert UnauthorizedCoordinator(msg.sender);
        if (order.state != PaybloTypes.OrderState.FINAL_FAILED || !order.failureVerified) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.LOCKED);
        }
        if (block.timestamp > order.deadline) revert Expired(orderId);
        uint256 attempt = order.attempt;
        order.state = PaybloTypes.OrderState.LOCKED;
        order.settler = address(0);
        order.providerRefHash = bytes32(0);
        order.quoteExpiry = 0;
        order.failureVerified = false;
        emit OrderReopened(orderId, attempt);
    }

    /// @inheritdoc ISettlementVault
    function cancelOrder(bytes32 orderId) external nonReentrant {
        Order storage order = _requireOrder(orderId);
        if (msg.sender != order.owner) revert NotOwner(msg.sender);
        if (order.state == PaybloTypes.OrderState.SETTLED || order.state == PaybloTypes.OrderState.CANCELLED) {
            revert TerminalOrder(orderId);
        }
        if (order.state != PaybloTypes.OrderState.LOCKED && order.state != PaybloTypes.OrderState.FINAL_FAILED) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.CANCELLED);
        }
        uint256 amount = order.maxDebitUsdc;
        address owner = order.owner;
        order.state = PaybloTypes.OrderState.CANCELLED;
        lockedBalance[owner] -= amount;
        availableBalance[owner] += amount;
        emit OrderCancelled(orderId, amount);
    }

    /// @notice Returns the stored order.
    /// @param orderId Order id.
    /// @return order Stored order. Missing ids return a zero owner.
    function getOrder(bytes32 orderId) external view returns (Order memory order) {
        order = _orders[orderId];
    }

    /// @notice Checks a terminal attestation against the stored attempt.
    /// @dev Does not apply the quote or order deadline. A valid payment may settle late.
    ///      Reverts unless the signer is the attestor and is not the settler.
    /// @param attestation Attestation to check.
    /// @param signature 65-byte attestor signature over the attestation digest.
    /// @param expected Status this call accepts.
    /// @return order Storage reference for the matching order.
    function _checkAttestation(
        PaybloTypes.PayoutAttestation calldata attestation,
        bytes calldata signature,
        PaybloTypes.AttestationStatus expected
    ) private view returns (Order storage order) {
        address signer = ECDSA.recover(hashAttestation(attestation), signature);
        if (signer == attestation.settler) revert SettlerCannotAttest(attestation.settler);
        if (signer != attestor) revert UnauthorizedVerifier(signer);
        order = _requireOrder(attestation.orderId);
        if (order.state != PaybloTypes.OrderState.PAYING && order.state != PaybloTypes.OrderState.RECONCILING) {
            revert InvalidTransition(order.state, PaybloTypes.OrderState.SETTLED);
        }
        if (attestation.attempt != order.attempt) revert AttemptNotIncreasing(order.attempt, attestation.attempt);
        if (attestation.status != expected) revert WrongStatus();
        PaybloTypes.Quote storage quote = _quotes[attestation.orderId][attestation.attempt];
        if (
            attestation.settler != quote.settler || attestation.recipientCommitment != quote.recipientCommitment
                || attestation.settlementAsset != quote.settlementAsset
                || attestation.principalUsdc != quote.principalUsdc || attestation.feeUsdc != quote.feeUsdc
                || attestation.amountInrPaise != quote.amountInrPaise
        ) revert AttestationMismatch();
        if (attestation.providerRefHash != order.providerRefHash) {
            revert ProviderMismatch(attestation.providerRefHash, order.providerRefHash);
        }
    }

    /// @notice Loads an order or reverts when it was never created.
    /// @param orderId Order id.
    /// @return order Storage reference.
    function _requireOrder(bytes32 orderId) private view returns (Order storage order) {
        order = _orders[orderId];
        if (order.owner == address(0)) revert UnknownOrder(orderId);
    }

    /// @notice Pulls the exact token amount from the caller.
    /// @param from Token holder.
    /// @param amount Native token units requested.
    /// @return received Native token units added to this contract.
    function _pull(address from, uint256 amount) private returns (uint256 received) {
        uint256 beforeBalance = settlementToken.balanceOf(address(this));
        settlementToken.safeTransferFrom(from, address(this), amount);
        received = settlementToken.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert FeeOnTransfer(amount, received);
    }

    /// @notice Sends the exact token amount.
    /// @param to Recipient.
    /// @param amount Native token units to send.
    function _push(address to, uint256 amount) private {
        uint256 beforeBalance = settlementToken.balanceOf(address(this));
        settlementToken.safeTransfer(to, amount);
        uint256 spent = beforeBalance - settlementToken.balanceOf(address(this));
        if (spent != amount) revert FeeOnTransfer(amount, spent);
    }
}

/// @notice Reads the registry bond token without widening ISettlerRegistry.
/// @dev Used once at construction to require the same token as the vault.
interface ISettlerRegistryView {
    /// @notice Returns the bond token.
    /// @return token Bond ERC-20.
    function bondToken() external view returns (address token);
}
