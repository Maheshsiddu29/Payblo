// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {SettlementVault} from "../../src/SettlementVault.sol";

/// @notice Mintable settlement token used only by tests.
contract MockToken is ERC20 {
    /// @notice Sets the token name and symbol.
    constructor() ERC20("Mock USDC", "USDC") {}

    /// @notice Mints test balances.
    /// @param to Recipient.
    /// @param amount Native token units.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Reports six decimals. Tests still pass amounts as integers.
    /// @return digits Six.
    function decimals() public pure override returns (uint8 digits) {
        digits = 6;
    }
}

/// @notice Token that withholds one unit on every transfer.
contract FeeOnTransferToken is ERC20 {
    /// @notice Sets the token name and symbol.
    constructor() ERC20("Fee Token", "FEE") {}

    /// @notice Mints test balances.
    /// @param to Recipient.
    /// @param amount Native token units.
    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    /// @notice Burns one unit from the transferred amount.
    /// @param from Sender, or zero for a mint.
    /// @param to Recipient, or zero for a burn.
    /// @param value Requested amount.
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value > 0) {
            super._update(from, to, value - 1);
            super._update(from, address(0), 1);
            return;
        }
        super._update(from, to, value);
    }
}

/// @notice Token that calls deposit again during transferFrom.
contract ReenteringToken {
    /// @notice Vault to reenter.
    address public vault;

    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    /// @notice Sets the vault after it has been deployed.
    /// @param vault_ Vault address.
    function setVault(address vault_) external {
        vault = vault_;
    }

    /// @notice Mints test balances.
    /// @param to Recipient.
    /// @param amount Native token units.
    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    /// @notice Approves a spender.
    /// @param spender Spender.
    /// @param amount Allowance in native token units.
    /// @return success Always true.
    function approve(address spender, uint256 amount) external returns (bool success) {
        allowance[msg.sender][spender] = amount;
        success = true;
    }

    /// @notice Moves tokens without a callback.
    /// @param to Recipient.
    /// @param amount Native token units.
    /// @return success Always true.
    function transfer(address to, uint256 amount) external returns (bool success) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        success = true;
    }

    /// @notice Moves tokens and tries to deposit again.
    /// @param from Holder.
    /// @param to Recipient.
    /// @param amount Native token units.
    /// @return success Always true when the reentrant call does not revert.
    function transferFrom(address from, address to, uint256 amount) external returns (bool success) {
        if (vault != address(0)) SettlementVault(vault).deposit(1);
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        success = true;
    }
}
