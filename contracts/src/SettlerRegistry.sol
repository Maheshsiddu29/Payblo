// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ISettlerRegistry} from "./ISettlerRegistry.sol";

/// @title SettlerRegistry
/// @notice Bond accounting for settlers. The bond token is the vault's settlement token.
/// @dev The vault is the only caller that can reserve or release a bond. This contract
///      does not slash. Pausing blocks new deposits and new reservations. Release and
///      withdrawal of unreserved bond stay available so an existing order can finish.
contract SettlerRegistry is ISettlerRegistry, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice Bond balances for one registered settler.
    /// @param registered True after registerAgent.
    /// @param active True when the settler may accept a new assignment.
    /// @param agentId Agent id chosen at registration.
    /// @param ensNamehash ENS namehash. This is not a display name and not proof of ownership.
    /// @param totalBond Deposited bond, in native token units.
    /// @param reservedBond Bond reserved by open attempts, in native token units.
    struct Settler {
        bool registered;
        bool active;
        bytes32 agentId;
        bytes32 ensNamehash;
        uint256 totalBond;
        uint256 reservedBond;
    }

    /// @notice One bond reservation. `used` stays true after release so the key cannot be reused.
    /// @param settler Settler whose bond is reserved.
    /// @param amount Reserved native token units.
    /// @param open True until releaseBond.
    /// @param used True once reserveBond has accepted this order and attempt.
    struct Reservation {
        address settler;
        uint256 amount;
        bool open;
        bool used;
    }

    /// @notice Settlement token used as bond. It must be the vault's settlement token.
    IERC20 public immutable bondToken;

    /// @notice Sum of settler totalBond values, in native token units.
    uint256 public totalRecordedBond;

    /// @notice Vault allowed to reserve and release bond. Set once.
    address public vault;

    mapping(address account => Settler) private _settlers;
    mapping(bytes32 agentId => address account) public agentAccount;
    mapping(bytes32 orderId => mapping(uint256 attempt => Reservation)) private _reservations;

    /// @notice An address argument was zero.
    error ZeroAddress();

    /// @notice A token amount was zero.
    error ZeroAmount();

    /// @notice The ENS namehash was zero.
    error ZeroNamehash();

    /// @notice The account is not registered.
    /// @param settler Account that was required to be registered.
    error NotRegistered(address settler);

    /// @notice The caller is not the vault.
    /// @param caller Account that sent the transaction.
    error UnauthorizedVault(address caller);

    /// @notice Registration must come from the settler account itself.
    /// @param caller Account that sent the transaction.
    error NotSettler(address caller);

    /// @notice This order and attempt already has a reservation.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    error ReservationExists(bytes32 orderId, uint256 attempt);

    /// @notice This order and attempt has no open reservation.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    error ReservationMissing(bytes32 orderId, uint256 attempt);

    /// @notice The token delivered a different amount than requested.
    /// @param expected Amount the caller requested, in native token units.
    /// @param actual Amount the token balance changed by, in native token units.
    error FeeOnTransfer(uint256 expected, uint256 actual);

    /// @notice The vault address was already configured.
    error VaultAlreadySet();

    /// @notice A settler registered.
    /// @param agentId Agent id.
    /// @param account Settler account.
    /// @param ensNamehash ENS namehash stored as the identity reference.
    event SettlerRegistered(bytes32 indexed agentId, address indexed account, bytes32 ensNamehash);

    /// @notice Bond tokens were deposited.
    /// @param settler Settler account.
    /// @param amountUsdc Native token units credited.
    event BondDeposited(address indexed settler, uint256 amountUsdc);

    /// @notice Bond was reserved for an attempt.
    /// @param settler Settler account.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param amountUsdc Native token units reserved.
    event BondReserved(address indexed settler, bytes32 indexed orderId, uint256 attempt, uint256 amountUsdc);

    /// @notice A reservation was released.
    /// @param settler Settler account.
    /// @param orderId Order id.
    /// @param attempt Attempt id.
    /// @param amountUsdc Native token units returned to available bond.
    event BondReleased(address indexed settler, bytes32 indexed orderId, uint256 attempt, uint256 amountUsdc);

    /// @notice Unreserved bond was withdrawn.
    /// @param settler Settler account.
    /// @param amountUsdc Native token units sent to the settler.
    event BondWithdrawn(address indexed settler, uint256 amountUsdc);

    /// @notice A settler changed its active flag.
    /// @param settler Settler account.
    /// @param active New active flag.
    event SettlerActivation(address indexed settler, bool active);

    /// @notice The vault allowed to move reservations was set.
    /// @param vault Vault address.
    event VaultSet(address indexed vault);

    /// @notice Sets the bond token and the owner.
    /// @dev The bond token cannot change. There is no slash function.
    /// @param bondToken_ ERC-20 used for bonds, in its native units.
    /// @param owner_ Administrator. This address cannot withdraw another settler's bond.
    constructor(address bondToken_, address owner_) Ownable(owner_) {
        if (bondToken_ == address(0) || owner_ == address(0)) revert ZeroAddress();
        bondToken = IERC20(bondToken_);
    }

    /// @notice Sets the only vault that may reserve or release bond.
    /// @dev Can be called once. Reverts if vault_ is zero or already set.
    /// @param vault_ Settlement vault.
    function setVault(address vault_) external onlyOwner {
        if (vault_ == address(0)) revert ZeroAddress();
        if (vault != address(0)) revert VaultAlreadySet();
        vault = vault_;
        emit VaultSet(vault_);
    }

    /// @notice Pauses new deposits and new reservations.
    /// @dev Release and unreserved withdrawal stay open.
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Clears the pause.
    function unpause() external onlyOwner {
        _unpause();
    }

    /// @inheritdoc ISettlerRegistry
    function registerAgent(bytes32 agentId, bytes32 ensNamehash, address account) external {
        if (account != msg.sender) revert NotSettler(msg.sender);
        if (account == address(0) || agentId == bytes32(0)) revert ZeroAddress();
        if (ensNamehash == bytes32(0)) revert ZeroNamehash();
        if (_settlers[account].registered || agentAccount[agentId] != address(0)) revert AlreadyRegistered(agentId);
        _settlers[account] = Settler({
            registered: true, active: false, agentId: agentId, ensNamehash: ensNamehash, totalBond: 0, reservedBond: 0
        });
        agentAccount[agentId] = account;
        emit SettlerRegistered(agentId, account, ensNamehash);
    }

    /// @inheritdoc ISettlerRegistry
    function depositBond(uint256 amountUsdc) external nonReentrant whenNotPaused {
        Settler storage settler = _settlers[msg.sender];
        if (!settler.registered) revert NotRegistered(msg.sender);
        if (amountUsdc == 0) revert ZeroAmount();
        uint256 received = _pull(msg.sender, amountUsdc);
        settler.totalBond += received;
        totalRecordedBond += received;
        emit BondDeposited(msg.sender, received);
    }

    /// @inheritdoc ISettlerRegistry
    function reserveBond(address settler, bytes32 orderId, uint256 attempt, uint256 amountUsdc)
        external
        nonReentrant
        whenNotPaused
        returns (uint256 reserved)
    {
        if (msg.sender != vault) revert UnauthorizedVault(msg.sender);
        Settler storage account = _settlers[settler];
        if (!account.registered) revert NotRegistered(settler);
        if (!account.active) revert SettlerInactive(settler);
        if (amountUsdc == 0) revert ZeroAmount();
        Reservation storage reservation = _reservations[orderId][attempt];
        if (reservation.used) revert ReservationExists(orderId, attempt);
        uint256 available = account.totalBond - account.reservedBond;
        if (available < amountUsdc) revert BondExceeded(available, amountUsdc);
        account.reservedBond += amountUsdc;
        reservation.settler = settler;
        reservation.amount = amountUsdc;
        reservation.open = true;
        reservation.used = true;
        emit BondReserved(settler, orderId, attempt, amountUsdc);
        reserved = account.reservedBond;
    }

    /// @inheritdoc ISettlerRegistry
    function releaseBond(bytes32 orderId, uint256 attempt) external nonReentrant {
        if (msg.sender != vault) revert UnauthorizedVault(msg.sender);
        Reservation storage reservation = _reservations[orderId][attempt];
        if (!reservation.open) revert ReservationMissing(orderId, attempt);
        uint256 amount = reservation.amount;
        address settler = reservation.settler;
        reservation.open = false;
        _settlers[settler].reservedBond -= amount;
        emit BondReleased(settler, orderId, attempt, amount);
    }

    /// @inheritdoc ISettlerRegistry
    function withdrawBond(uint256 amountUsdc) external nonReentrant {
        Settler storage settler = _settlers[msg.sender];
        if (!settler.registered) revert NotRegistered(msg.sender);
        if (amountUsdc == 0) revert ZeroAmount();
        uint256 available = settler.totalBond - settler.reservedBond;
        if (available < amountUsdc) revert BondExceeded(available, amountUsdc);
        settler.totalBond -= amountUsdc;
        totalRecordedBond -= amountUsdc;
        _push(msg.sender, amountUsdc);
        emit BondWithdrawn(msg.sender, amountUsdc);
    }

    /// @inheritdoc ISettlerRegistry
    function setActive(bool active) external {
        Settler storage settler = _settlers[msg.sender];
        if (!settler.registered) revert NotRegistered(msg.sender);
        settler.active = active;
        emit SettlerActivation(msg.sender, active);
    }

    /// @notice Returns bond that is not reserved.
    /// @param settler Settler account.
    /// @return available totalBond minus reservedBond, in native token units.
    function availableBond(address settler) external view returns (uint256 available) {
        Settler storage account = _settlers[settler];
        available = account.totalBond - account.reservedBond;
    }

    /// @notice Returns deposited bond.
    /// @param settler Settler account.
    /// @return total Native token units deposited.
    function totalBondOf(address settler) external view returns (uint256 total) {
        total = _settlers[settler].totalBond;
    }

    /// @notice Returns reserved bond.
    /// @param settler Settler account.
    /// @return reserved Native token units reserved.
    function reservedBondOf(address settler) external view returns (uint256 reserved) {
        reserved = _settlers[settler].reservedBond;
    }

    /// @notice Returns whether the settler can accept a new assignment.
    /// @param settler Settler account.
    /// @return active Registration active flag.
    function isActive(address settler) external view returns (bool active) {
        active = _settlers[settler].active;
    }

    /// @notice Returns whether the account is registered.
    /// @param settler Settler account.
    /// @return registered Registration flag.
    function isRegistered(address settler) external view returns (bool registered) {
        registered = _settlers[settler].registered;
    }

    /// @notice Pulls the exact token amount or reverts.
    /// @dev Rejects a fee-on-transfer token because the received amount would not match.
    /// @param from Account that approved this contract.
    /// @param amount Native token units requested.
    /// @return received Native token units added to this contract's balance.
    function _pull(address from, uint256 amount) private returns (uint256 received) {
        uint256 beforeBalance = bondToken.balanceOf(address(this));
        bondToken.safeTransferFrom(from, address(this), amount);
        received = bondToken.balanceOf(address(this)) - beforeBalance;
        if (received != amount) revert FeeOnTransfer(amount, received);
    }

    /// @notice Sends the exact token amount or reverts.
    /// @dev Rejects a fee-on-transfer token because the balance change would not match.
    /// @param to Recipient.
    /// @param amount Native token units to send.
    function _push(address to, uint256 amount) private {
        uint256 beforeBalance = bondToken.balanceOf(address(this));
        bondToken.safeTransfer(to, amount);
        uint256 spent = beforeBalance - bondToken.balanceOf(address(this));
        if (spent != amount) revert FeeOnTransfer(amount, spent);
    }
}
