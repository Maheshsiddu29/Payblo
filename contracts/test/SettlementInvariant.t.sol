// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {SettlerRegistry} from "../src/SettlerRegistry.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {MockToken} from "./mocks/MockToken.sol";

/// @notice Calls deposit and withdraw paths in random order.
contract SettlementHandler {
    Vm private constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    MockToken internal token;
    SettlerRegistry internal registry;
    SettlementVault internal vault;
    address internal customer;
    address internal settler;

    /// @notice Stores the contracts the invariant campaign will call.
    /// @param token_ Settlement and bond token.
    /// @param registry_ Bond registry.
    /// @param vault_ Customer vault.
    /// @param customer_ Funded customer.
    /// @param settler_ Registered settler.
    constructor(
        MockToken token_,
        SettlerRegistry registry_,
        SettlementVault vault_,
        address customer_,
        address settler_
    ) {
        token = token_;
        registry = registry_;
        vault = vault_;
        customer = customer_;
        settler = settler_;
    }

    /// @notice Deposits a bounded amount of customer funds.
    /// @param amount Seed for the deposit size, in native token units.
    function depositCustomer(uint256 amount) external {
        amount = _bound(amount, 1, 1_000_000);
        token.mint(customer, amount);
        VM.prank(customer);
        token.approve(address(vault), amount);
        VM.prank(customer);
        vault.deposit(amount);
    }

    /// @notice Withdraws a bounded slice of available customer funds.
    /// @param amount Seed for the withdrawal size, in native token units.
    function withdrawCustomer(uint256 amount) external {
        uint256 available = vault.availableBalance(customer);
        if (available == 0) return;
        amount = _bound(amount, 1, available);
        VM.prank(customer);
        vault.withdraw(amount);
    }

    /// @notice Deposits a bounded amount of settler bond.
    /// @param amount Seed for the deposit size, in native token units.
    function depositBond(uint256 amount) external {
        amount = _bound(amount, 1, 1_000_000);
        token.mint(settler, amount);
        VM.prank(settler);
        token.approve(address(registry), amount);
        VM.prank(settler);
        registry.depositBond(amount);
    }

    /// @notice Withdraws a bounded slice of unreserved bond.
    /// @param amount Seed for the withdrawal size, in native token units.
    function withdrawBond(uint256 amount) external {
        uint256 available = registry.availableBond(settler);
        if (available == 0) return;
        amount = _bound(amount, 1, available);
        VM.prank(settler);
        registry.withdrawBond(amount);
    }

    /// @notice Maps a seed into an inclusive range.
    /// @param value Seed.
    /// @param min Lower bound.
    /// @param max Upper bound.
    /// @return result Value from min through max.
    function _bound(uint256 value, uint256 min, uint256 max) private pure returns (uint256 result) {
        result = min + (value % (max - min + 1));
    }
}

/// @notice Checks vault solvency, registry solvency, and reservation bounds.
contract SettlementInvariantTest is Test {
    MockToken internal token;
    SettlerRegistry internal registry;
    SettlementVault internal vault;
    SettlementHandler internal handler;
    address internal settler = makeAddr("settler");

    /// @notice Deploys a funded vault and targets only the handler.
    function setUp() public {
        address owner = makeAddr("owner");
        address coordinator = makeAddr("coordinator");
        address attestor = makeAddr("attestor");
        address customer = makeAddr("customer");
        token = new MockToken();
        registry = new SettlerRegistry(address(token), owner);
        vault = new SettlementVault(address(token), address(registry), owner, coordinator, attestor);
        vm.prank(owner);
        registry.setVault(address(vault));
        vm.prank(settler);
        registry.registerAgent(keccak256("agent"), keccak256("settler.eth"), settler);
        handler = new SettlementHandler(token, registry, vault, customer, settler);
        targetContract(address(handler));
    }

    /// @notice Vault token balance covers customer available and locked funds.
    function invariant_vaultSolvency() public view {
        assertGe(token.balanceOf(address(vault)), vault.customerLiability());
    }

    /// @notice Registry token balance covers recorded settler bonds.
    function invariant_registrySolvency() public view {
        assertGe(token.balanceOf(address(registry)), registry.totalRecordedBond());
    }

    /// @notice Reserved bond does not exceed deposited bond.
    function invariant_reservationBounds() public view {
        assertLe(registry.reservedBondOf(settler), registry.totalBondOf(settler));
    }

    /// @notice Deposits and withdrawals explain the whole token balance in this campaign.
    function invariant_settlementConservation() public view {
        assertEq(token.balanceOf(address(vault)), vault.customerLiability());
        assertEq(token.balanceOf(address(registry)), registry.totalRecordedBond());
    }
}
