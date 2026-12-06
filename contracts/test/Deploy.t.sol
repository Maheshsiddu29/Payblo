// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Deploy} from "../script/Deploy.s.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {SettlerRegistry} from "../src/SettlerRegistry.sol";
import {MockToken} from "./mocks/MockToken.sol";

/// @notice Token reporting eighteen decimals, to prove the script refuses it.
contract WrongDecimalsToken is ERC20 {
    /// @notice Sets the token name and symbol.
    constructor() ERC20("Wrong", "USDC") {}

    /// @notice Reports eighteen decimals.
    /// @return digits Eighteen.
    function decimals() public pure override returns (uint8 digits) {
        digits = 18;
    }
}

/// @notice Checks the deploy script's preflight and its post-deploy wiring.
/// @dev Runs the real script against a local token rather than a network, so
///      every refusal is proven without sending a transaction anywhere.
contract DeployTest is Test {
    Deploy internal script;
    MockToken internal token;

    address internal owner = makeAddr("owner");
    address internal coordinator = makeAddr("coordinator");
    address internal attestor = makeAddr("attestor");

    /// @notice Deploys the script and a six-decimal token.
    function setUp() public {
        script = new Deploy();
        token = new MockToken();
    }

    /// @notice Builds a valid config that individual tests then spoil one field of.
    /// @return config Addresses the deployment needs.
    function _config() internal view returns (Deploy.Config memory config) {
        config = Deploy.Config({
            settlementToken: address(token),
            owner: owner,
            coordinator: coordinator,
            attestor: attestor,
            allowUnverifiableToken: false
        });
    }

    /// @notice Runs a real deployment with this contract as owner and deployer.
    /// @dev The owner is this test contract rather than a fresh address because
    ///      vm.prank and vm.startBroadcast cannot both be active, and the
    ///      script broadcasts. Deploying as the caller is also what a real run
    ///      does: the deploying key is the owner.
    /// @return registry The deployed registry.
    /// @return vault The deployed vault.
    function _deployAsOwner() internal returns (SettlerRegistry registry, SettlementVault vault) {
        Deploy.Config memory config = _config();
        config.owner = address(this);
        return script.deploy(config);
    }

    /// @notice The script wires the registry and vault to each other and the token.
    function test_deploysAndWiresBothContracts() public {
        (SettlerRegistry registry, SettlementVault vault) = _deployAsOwner();

        assertEq(address(registry.bondToken()), address(token), "registry bond token");
        assertEq(registry.vault(), address(vault), "registry vault");
        assertEq(registry.owner(), address(this), "registry owner");
        assertEq(address(vault.settlementToken()), address(token), "vault token");
        assertEq(address(vault.registry()), address(registry), "vault registry");
        assertEq(vault.owner(), address(this), "vault owner");
        assertEq(vault.coordinator(), coordinator, "vault coordinator");
        assertEq(vault.attestor(), attestor, "vault attestor");
    }

    /// @notice setVault is spent by the script, so it cannot be repointed later.
    function test_registryVaultCannotBeRepointedAfterDeploy() public {
        (SettlerRegistry registry,) = _deployAsOwner();

        vm.expectRevert(SettlerRegistry.VaultAlreadySet.selector);
        registry.setVault(makeAddr("imposter"));
    }

    /// @notice A zero settlement token is refused before anything is deployed.
    function test_refusesZeroSettlementToken() public {
        Deploy.Config memory config = _config();
        config.settlementToken = address(0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroConfig.selector, "SETTLEMENT_TOKEN"));
        script.deploy(config);
    }

    /// @notice A zero owner is refused.
    function test_refusesZeroOwner() public {
        Deploy.Config memory config = _config();
        config.owner = address(0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroConfig.selector, "VAULT_OWNER"));
        script.deploy(config);
    }

    /// @notice A zero coordinator is refused.
    function test_refusesZeroCoordinator() public {
        Deploy.Config memory config = _config();
        config.coordinator = address(0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroConfig.selector, "COORDINATOR"));
        script.deploy(config);
    }

    /// @notice A zero attestor is refused.
    function test_refusesZeroAttestor() public {
        Deploy.Config memory config = _config();
        config.attestor = address(0);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.ZeroConfig.selector, "ATTESTOR"));
        script.deploy(config);
    }

    /// @notice One account given both roles is refused in preflight, not by the vault.
    function test_refusesCoordinatorEqualToAttestor() public {
        Deploy.Config memory config = _config();
        config.attestor = coordinator;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.RolesNotDistinct.selector, coordinator));
        script.deploy(config);
    }

    /// @notice A token reporting other than six decimals is refused.
    function test_refusesTokenWithWrongDecimals() public {
        WrongDecimalsToken wrong = new WrongDecimalsToken();
        Deploy.Config memory config = _config();
        config.settlementToken = address(wrong);
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnexpectedDecimals.selector, address(wrong), 18, 6));
        script.deploy(config);
    }

    /// @notice An address that is not a contract is refused as the token.
    function test_refusesSettlementTokenThatIsNotAContract() public {
        address notAToken = makeAddr("eoa");
        Deploy.Config memory config = _config();
        config.settlementToken = notAToken;
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotAnErc20.selector, notAToken));
        script.deploy(config);
    }

    /// @notice The vault's own constructor refuses a registry on another token.
    /// @dev Proves the vault and registry can never be wired to different
    ///      tokens even if a deployment were attempted out of order.
    function test_vaultRefusesRegistryOnADifferentToken() public {
        MockToken other = new MockToken();
        SettlerRegistry foreign = new SettlerRegistry(address(other), owner);

        vm.expectRevert(SettlementVault.BondTokenMismatch.selector);
        new SettlementVault(address(token), address(foreign), owner, coordinator, attestor);
    }

    /// @notice A deployer who is not the owner is refused before anything deploys.
    /// @dev Without this check both contracts would deploy and setVault would
    ///      then revert, leaving a registry that can never reach its vault.
    function test_refusesDeployerThatIsNotTheOwner() public {
        address stranger = makeAddr("stranger");
        Deploy.Config memory config = _config();

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Deploy.DeployerIsNotOwner.selector, stranger, owner));
        script.deploy(config);
    }

    /// @notice An unreadable token is still refused unless it is acknowledged.
    /// @dev This is the default, so a wrong address cannot slip through on a
    ///      chain where the check does work.
    function test_refusesUnreadableTokenByDefault() public {
        address notAToken = makeAddr("eoa");
        Deploy.Config memory config = _config();
        config.settlementToken = notAToken;

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.NotAnErc20.selector, notAToken));
        script.deploy(config);
    }

    /// @notice Acknowledging an unreadable token lets the deployment proceed.
    /// @dev Needed on Hedera, where an HTS token is an EIP-7702 delegation to
    ///      the HTS system contract and the local EVM cannot execute it. The
    ///      token is verified off chain instead.
    function test_allowsUnreadableTokenWhenAcknowledged() public {
        Deploy.Config memory config = _config();
        config.owner = address(this);
        config.settlementToken = makeAddr("htsFacade");
        config.allowUnverifiableToken = true;

        (SettlerRegistry registry, SettlementVault vault) = script.deploy(config);

        assertEq(address(registry.bondToken()), config.settlementToken, "registry bond token");
        assertEq(registry.vault(), address(vault), "registry vault");
    }

    /// @notice Wrong decimals are refused even when unreadable tokens are allowed.
    /// @dev The acknowledgement covers a read the EVM cannot perform, not a
    ///      read that answered with the wrong number.
    function test_refusesWrongDecimalsEvenWhenUnverifiableIsAllowed() public {
        WrongDecimalsToken wrong = new WrongDecimalsToken();
        Deploy.Config memory config = _config();
        config.settlementToken = address(wrong);
        config.allowUnverifiableToken = true;

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(Deploy.UnexpectedDecimals.selector, address(wrong), 18, 6));
        script.deploy(config);
    }
}
