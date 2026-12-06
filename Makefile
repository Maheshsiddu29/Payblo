# Payblo developer commands. Run `make help` to list targets.
#
# These targets wrap the pnpm scripts and Foundry commands from README.md.
#
# Exactly one target sends a transaction: deploy-hedera-broadcast. Every other
# target is read-only or local. deploy-hedera-dry simulates the same deployment
# and sends nothing, so run that first.

SHELL := /bin/bash
.DEFAULT_GOAL := help

CONTRACTS := contracts
NODE_MAJOR_MIN := 22
PNPM_VERSION := 11.19.0

# Hedera testnet, EVM chain 296.
HEDERA_TESTNET_RPC_URL ?= https://testnet.hashio.io/api
# USDC on Hedera testnet, token id 0.0.429274, as published by Circle. Its EVM
# address is the token id in hex. Hedera testnet carries many unrelated tokens
# whose symbol is also "USDC", so the address is what identifies it.
HEDERA_USDC ?= 0x0000000000000000000000000000000000068cda

.PHONY: help check-tools setup submodules install env \
	build typecheck test \
	contracts-build contracts-test contracts-fmt contracts-fmt-check contracts-sizes \
	dev-api dev-web check clean \
	verify-settlement-token deploy-hedera-dry deploy-hedera-broadcast

help: ## List targets.
	@grep -E '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-20s\033[0m %s\n", $$1, $$2}'

# --- Setup -----------------------------------------------------------------

check-tools: ## Verify git, Node.js >= 22, pnpm 11.19, and Foundry are installed.
	@command -v git >/dev/null || { echo "git is not installed"; exit 1; }
	@command -v node >/dev/null || { echo "Node.js is not installed (need >= $(NODE_MAJOR_MIN))"; exit 1; }
	@major=$$(node -p 'process.versions.node.split(".")[0]'); \
		[ "$$major" -ge $(NODE_MAJOR_MIN) ] || { echo "Node.js $$major found, need >= $(NODE_MAJOR_MIN)"; exit 1; }
	@command -v pnpm >/dev/null || { echo "pnpm is not installed (need $(PNPM_VERSION)); try: corepack enable"; exit 1; }
	@v=$$(pnpm -v); [ "$$v" = "$(PNPM_VERSION)" ] || echo "warning: pnpm $$v found, repo pins $(PNPM_VERSION)"
	@command -v forge >/dev/null || { echo "Foundry is not installed; see https://getfoundry.sh"; exit 1; }
	@echo "node $$(node -v), pnpm $$(pnpm -v), $$(forge --version | head -1)"

setup: check-tools submodules install env ## First-time setup: tools, submodules, deps, .env.

submodules: ## Fetch forge-std and OpenZeppelin at their pinned commits.
	git submodule update --init --recursive

install: ## Install JavaScript dependencies from the lockfile.
	pnpm install --frozen-lockfile

env: ## Create .env from .env.example if it does not exist.
	@if [ -f .env ]; then echo ".env already exists, leaving it alone"; \
	else cp .env.example .env && echo "created .env from .env.example"; fi

# --- TypeScript ------------------------------------------------------------

build: ## Build the API, web app, and shared package.
	pnpm build

typecheck: ## Type-check every TypeScript package.
	pnpm typecheck

test: ## Run API and shared package tests (node:test).
	pnpm test

dev-api: ## Run the API with watch mode on http://127.0.0.1:3001.
	pnpm dev:api

dev-web: ## Run the web app on http://127.0.0.1:3000.
	pnpm dev:web

# --- Contracts -------------------------------------------------------------

contracts-build: ## Compile contracts.
	forge build --root $(CONTRACTS)

contracts-test: ## Run Foundry tests, including fuzz and invariant tests.
	forge test --root $(CONTRACTS)

contracts-fmt: ## Format Solidity sources in place.
	forge fmt --root $(CONTRACTS)

contracts-fmt-check: ## Fail if Solidity sources are not formatted.
	forge fmt --check --root $(CONTRACTS)

contracts-sizes: ## Show compiled contract sizes.
	forge build --sizes --root $(CONTRACTS)

# --- Aggregate -------------------------------------------------------------

check: typecheck test contracts-fmt-check contracts-build contracts-test ## Run every check CI would run.

verify-settlement-token: ## Read the settlement token's decimals and symbol through the Hedera node.
	@# An HTS token has no EVM bytecode: it is an EIP-7702 delegation to the
	@# HTS system contract at 0x167, which only the network resolves. A local
	@# simulation therefore cannot read it, so this check has to run against
	@# the node. Run it before any broadcast.
	@echo "token    $(HEDERA_USDC)"
	@echo -n "chain id "; cast chain-id --rpc-url $(HEDERA_TESTNET_RPC_URL)
	@echo -n "decimals "; cast call $(HEDERA_USDC) "decimals()(uint8)" --rpc-url $(HEDERA_TESTNET_RPC_URL)
	@echo -n "symbol   "; cast call $(HEDERA_USDC) "symbol()(string)" --rpc-url $(HEDERA_TESTNET_RPC_URL)

deploy-hedera-dry: ## Simulate the Hedera testnet deployment. Sends no transaction.
	@# Requires VAULT_OWNER, COORDINATOR and ATTESTOR in the environment.
	@# VAULT_OWNER must be the deploying account: setVault is onlyOwner and
	@# can be called only once.
	cd $(CONTRACTS) && SETTLEMENT_TOKEN=$(HEDERA_USDC) ALLOW_UNVERIFIABLE_TOKEN=true \
		forge script script/Deploy.s.sol:Deploy \
		--rpc-url $(HEDERA_TESTNET_RPC_URL) --sender $$VAULT_OWNER

deploy-hedera-broadcast: verify-settlement-token ## Broadcast the Hedera testnet deployment. Prompts for the key.
	@# The only target that sends a transaction. --interactives 1 prompts for the
	@# deploying key, so it never enters the environment, the shell history, or
	@# the process arguments. --slow sends each transaction only after the
	@# previous one is confirmed: the Hedera relay does not queue a transaction
	@# whose nonce is ahead, so without it only the first deployment lands.
	cd $(CONTRACTS) && SETTLEMENT_TOKEN=$(HEDERA_USDC) ALLOW_UNVERIFIABLE_TOKEN=true \
		forge script script/Deploy.s.sol:Deploy \
		--rpc-url $(HEDERA_TESTNET_RPC_URL) --sender $$VAULT_OWNER \
		--broadcast --slow --interactives 1

clean: ## Remove build output (dist, .next, Foundry out and cache).
	rm -rf apps/api/dist packages/shared/dist apps/web/.next
	forge clean --root $(CONTRACTS)
