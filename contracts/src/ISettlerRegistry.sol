// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @title ISettlerRegistry
/// @notice Required settler bond operations for Phase 2. This file holds no bond balances.
/// @dev Bond accounting stays separate from customer deposits. available bond is
///      total bond minus reserved bond. Reported fiat liquidity is off-chain demo
///      state and is not a parameter of these functions.
interface ISettlerRegistry {
    /// @notice The settler does not have enough unreserved bond.
    /// @param availableBond Bond that is not reserved, in native token units.
    /// @param requested Bond the call tried to reserve or withdraw, in native token units.
    error BondExceeded(uint256 availableBond, uint256 requested);

    /// @notice A withdrawal was attempted while bond was still reserved.
    /// @param reservedBond Bond currently reserved, in native token units.
    error BondStillReserved(uint256 reservedBond);

    /// @notice The settler is not active.
    /// @param settler Settler account.
    error SettlerInactive(address settler);

    /// @notice The agent id is already registered.
    /// @param agentId Rejected id.
    error AlreadyRegistered(bytes32 agentId);

    /// @notice Registers a settler. The registration starts inactive until bond is posted
    ///         and the settler is activated.
    /// @dev Does not credit a bond and does not accept customer funds. Reverts if
    ///      agentId or account is already registered, or ensNamehash is zero.
    ///      The namehash is the canonical identity. This call does not prove ENS ownership.
    /// @param agentId Unique agent id.
    /// @param ensNamehash ENS namehash. A display name is not stored.
    /// @param account Settler account that will sign quotes and receive reimbursement.
    function registerAgent(bytes32 agentId, bytes32 ensNamehash, address account) external;

    /// @notice Adds settlement-asset units to the caller's total bond.
    /// @dev Increases total and available bond. Reverts if amountUsdc is zero or the
    ///      token transfer delivers a different amount.
    /// @param amountUsdc Native token units to add.
    function depositBond(uint256 amountUsdc) external;

    /// @notice Reserves bond for one assigned order.
    /// @dev Decreases available bond and increases reserved bond by amountUsdc.
    ///      Reverts if the settler is inactive or available bond is too small.
    ///      Customer deposits cannot be used as bond.
    /// @param settler Settler whose bond is reserved.
    /// @param orderId Order the reservation covers.
    /// @param attempt Attempt the reservation covers. The pair cannot be reused.
    /// @param amountUsdc Native token units to reserve. The vault passes the assigned principal.
    /// @return reserved Total bond reserved for this settler after the call, in native token units.
    function reserveBond(address settler, bytes32 orderId, uint256 attempt, uint256 amountUsdc)
        external
        returns (uint256 reserved);

    /// @notice Releases one reservation after settlement, verified failure, or a prevented assignment.
    /// @dev Decreases reserved bond by the stored amount. Reverts if the attempt has
    ///      no open reservation. A released key cannot be reserved or released again.
    /// @param orderId Order the reservation covered.
    /// @param attempt Attempt the reservation covered.
    function releaseBond(bytes32 orderId, uint256 attempt) external;

    /// @notice Withdraws bond that is not reserved.
    /// @dev Decreases total and available bond. Reverts if amountUsdc is zero or
    ///      greater than available bond.
    /// @param amountUsdc Native token units to withdraw to the caller.
    function withdrawBond(uint256 amountUsdc) external;

    /// @notice Activates or deactivates the caller.
    /// @dev An inactive settler cannot take a new assignment. Deactivation does not
    ///      cancel a payment that already started and does not release reserved bond.
    /// @param active True to activate and false to deactivate.
    function setActive(bool active) external;
}
