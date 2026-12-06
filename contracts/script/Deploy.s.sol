// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Script} from "forge-std/Script.sol";
import {console} from "forge-std/console.sol";
import {SettlementVault} from "../src/SettlementVault.sol";
import {SettlerRegistry} from "../src/SettlerRegistry.sol";

/// @notice Minimal ERC-20 reads used to check the settlement token is real.
/// @dev Hedera exposes an HTS token through this facade at the EVM address
///      derived from its token id. A token that does not answer these calls is
///      not usable as the settlement token.
interface IERC20Facts {
    /// @notice Decimals the token reports.
    /// @return decimals Decimal places, 6 for USDC.
    function decimals() external view returns (uint8 decimals);

    /// @notice Symbol the token reports.
    /// @return symbol Ticker text.
    function symbol() external view returns (string memory symbol);
}

/// @notice Deploys SettlerRegistry and SettlementVault and wires them together.
/// @dev Every address comes from the environment; nothing is hardcoded, so this
///      script cannot send funds to an address baked in at authoring time. Run
///      without --broadcast for a simulation: Foundry sends no transaction and
///      the addresses printed are simulated, not deployed. Nothing is written
///      to disk here on purpose. A dry run must not leave a file that looks
///      like a deployment record; the real record is Foundry's own
///      broadcast/ artifact, which exists only after an actual broadcast.
contract Deploy is Script {
    /// @notice Decimals the settlement token must report.
    /// @dev USDC is 6. A token reporting anything else would silently rescale
    ///      every amount in the protocol, so it is refused rather than used.
    uint8 internal constant EXPECTED_DECIMALS = 6;

    /// @notice Everything the deployment needs, read once and passed explicitly.
    /// @dev Kept separate from the environment so the deployment can be tested
    ///      without setting process-wide variables, which are global and would
    ///      leak between test cases.
    /// @param settlementToken Only token the vault and registry accept.
    /// @param owner Administrator of both contracts. Must be the deployer.
    /// @param coordinator Account that assigns quotes and starts payment.
    /// @param attestor Account that signs terminal attestations.
    /// @param allowUnverifiableToken Permit a token whose ERC-20 reads cannot
    ///        be executed by the local EVM. Required on Hedera, where an HTS
    ///        token is an EIP-7702 delegation to the HTS system contract at
    ///        0x167 that only the network itself resolves, so a local
    ///        simulation cannot read it. Never silently assumed.
    struct Config {
        address settlementToken;
        address owner;
        address coordinator;
        address attestor;
        bool allowUnverifiableToken;
    }

    /// @notice The deploying key is not the address given as owner.
    /// @dev setVault is onlyOwner and can be called only once. If the deployer
    ///      were not the owner, the registry and vault would both deploy and
    ///      then setVault would revert, leaving a registry that can never be
    ///      pointed at its vault and must be redeployed. Refused in preflight.
    /// @param deployer Account sending the transactions.
    /// @param owner Account given as owner.
    error DeployerIsNotOwner(address deployer, address owner);

    /// @notice A required address from the environment was zero.
    /// @param name Environment variable that held it.
    error ZeroConfig(string name);

    /// @notice The coordinator and attestor were the same account.
    /// @dev The vault's constructor refuses this too. Checking first turns a
    ///      failed broadcast into a failed preflight.
    /// @param account The account given for both roles.
    error RolesNotDistinct(address account);

    /// @notice The settlement token does not report the expected decimals.
    /// @param token Token that was checked.
    /// @param actual Decimals it reported.
    /// @param expected Decimals required.
    error UnexpectedDecimals(address token, uint8 actual, uint8 expected);

    /// @notice The settlement token did not answer the ERC-20 reads locally.
    /// @dev On Hedera this is expected for a real HTS token and is not a fault:
    ///      the token is an EIP-7702 delegation to the HTS system contract,
    ///      which only the network resolves. Verify it off chain instead, with
    ///      `make verify-settlement-token`, then set ALLOW_UNVERIFIABLE_TOKEN.
    /// @param token Address that was checked.
    error NotAnErc20(address token);

    /// @notice Wiring did not hold after deployment.
    /// @param what Field that was wrong.
    error WiringFailed(string what);

    /// @notice Reads the environment and runs the deployment.
    /// @dev Entry point for `forge script`. Reads SETTLEMENT_TOKEN,
    ///      VAULT_OWNER, COORDINATOR and ATTESTOR, then hands them to deploy.
    ///      Run without --broadcast to simulate: Foundry sends no transaction
    ///      and the addresses printed are simulated, not deployed.
    /// @return registry The deployed bond registry.
    /// @return vault The deployed settlement vault.
    function run() external returns (SettlerRegistry registry, SettlementVault vault) {
        Config memory config = Config({
            settlementToken: vm.envAddress("SETTLEMENT_TOKEN"),
            owner: vm.envAddress("VAULT_OWNER"),
            coordinator: vm.envAddress("COORDINATOR"),
            attestor: vm.envAddress("ATTESTOR"),
            allowUnverifiableToken: vm.envOr("ALLOW_UNVERIFIABLE_TOKEN", false)
        });
        return deploy(config);
    }

    /// @notice Deploys the registry and vault, wires them, and checks the result.
    /// @dev Refuses to continue if any address is zero, if the coordinator
    ///      equals the attestor, or if the deployer is not the owner, so a
    ///      mistake costs nothing instead of stranding a half-wired registry.
    ///      Verifies the token answers the ERC-20 reads with the expected
    ///      decimals before deploying anything. Deploys SettlerRegistry first
    ///      because the vault's constructor reads the registry's bond token and
    ///      reverts on a mismatch, then calls setVault, which can only ever be
    ///      called once. Reverts rather than returning if any post-deploy
    ///      invariant does not hold.
    /// @param config Addresses the deployment needs.
    /// @return registry The deployed bond registry.
    /// @return vault The deployed settlement vault.
    function deploy(Config memory config) public returns (SettlerRegistry registry, SettlementVault vault) {
        if (config.settlementToken == address(0)) revert ZeroConfig("SETTLEMENT_TOKEN");
        if (config.owner == address(0)) revert ZeroConfig("VAULT_OWNER");
        if (config.coordinator == address(0)) revert ZeroConfig("COORDINATOR");
        if (config.attestor == address(0)) revert ZeroConfig("ATTESTOR");
        if (config.coordinator == config.attestor) revert RolesNotDistinct(config.coordinator);
        if (msg.sender != config.owner) revert DeployerIsNotOwner(msg.sender, config.owner);

        _assertSettlementToken(config.settlementToken, config.allowUnverifiableToken);

        console.log("chain id        ", block.chainid);
        console.log("settlement token", config.settlementToken);
        console.log("owner, deployer ", config.owner);
        console.log("coordinator     ", config.coordinator);
        console.log("attestor        ", config.attestor);

        vm.startBroadcast(config.owner);
        registry = new SettlerRegistry(config.settlementToken, config.owner);
        vault = new SettlementVault(
            config.settlementToken, address(registry), config.owner, config.coordinator, config.attestor
        );
        registry.setVault(address(vault));
        vm.stopBroadcast();

        _verifyWiring(registry, vault, config);

        console.log("SettlerRegistry ", address(registry));
        console.log("SettlementVault ", address(vault));
        return (registry, vault);
    }

    /// @notice Checks the settlement token answers ERC-20 reads as expected.
    /// @dev Uses a low-level staticcall so a non-contract or a contract without
    ///      the function is reported as not an ERC-20 instead of reverting
    ///      without explanation. Hedera testnet has many tokens whose symbol is
    ///      "USDC", so the symbol is logged for the operator to read rather
    ///      than compared: the address is what identifies the token, and the
    ///      operator confirms it against Circle's published id.
    ///
    ///      A read that the local EVM cannot execute is only tolerated when the
    ///      operator passed allowUnverifiable, and it is logged loudly when it
    ///      is. Wrong decimals are refused either way, because that is a real
    ///      answer and a wrong one.
    /// @param token Address to check.
    /// @param allowUnverifiable Accept a token the local EVM cannot read.
    function _assertSettlementToken(address token, bool allowUnverifiable) internal view {
        (bool ok, bytes memory out) = token.staticcall(abi.encodeCall(IERC20Facts.decimals, ()));
        if (!ok || out.length != 32) {
            if (!allowUnverifiable) revert NotAnErc20(token);
            console.log("WARNING: token decimals could not be read by the local EVM.");
            console.log("         Expected for a Hedera HTS token. Verify it off chain");
            console.log("         with `make verify-settlement-token` before broadcasting.");
            console.log("token (unverified locally)", token);
            return;
        }

        uint8 decimals = abi.decode(out, (uint8));
        if (decimals != EXPECTED_DECIMALS) {
            revert UnexpectedDecimals(token, decimals, EXPECTED_DECIMALS);
        }

        (bool symbolOk, bytes memory symbolOut) = token.staticcall(abi.encodeCall(IERC20Facts.symbol, ()));
        if (symbolOk && symbolOut.length > 0) {
            console.log("token symbol    ", abi.decode(symbolOut, (string)));
        }
        console.log("token decimals  ", decimals);
    }

    /// @notice Checks every link between the two contracts after deployment.
    /// @dev Reverts on the first field that is wrong. Without this a deployment
    ///      could finish with the registry pointing at nothing, leaving a vault
    ///      that can never reserve bond and a setVault that cannot be called
    ///      again to fix it.
    /// @param registry Deployed registry.
    /// @param vault Deployed vault.
    /// @param config Addresses the deployment was asked for.
    function _verifyWiring(SettlerRegistry registry, SettlementVault vault, Config memory config) internal view {
        address token = config.settlementToken;
        if (address(registry.bondToken()) != token) revert WiringFailed("registry.bondToken");
        if (registry.vault() != address(vault)) revert WiringFailed("registry.vault");
        if (registry.owner() != config.owner) revert WiringFailed("registry.owner");
        if (address(vault.settlementToken()) != token) revert WiringFailed("vault.settlementToken");
        if (address(vault.registry()) != address(registry)) revert WiringFailed("vault.registry");
        if (vault.owner() != config.owner) revert WiringFailed("vault.owner");
        if (vault.coordinator() != config.coordinator) revert WiringFailed("vault.coordinator");
        if (vault.attestor() != config.attestor) revert WiringFailed("vault.attestor");
    }
}
