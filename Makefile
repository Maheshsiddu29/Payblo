# Payblo developer commands. Run `make help` to list targets.
#
# These targets wrap the pnpm scripts and Foundry commands from README.md.
# None of them deploy contracts or send transactions.

SHELL := /bin/bash
.DEFAULT_GOAL := help

CONTRACTS := contracts
NODE_MAJOR_MIN := 22
PNPM_VERSION := 11.19.0

.PHONY: help check-tools setup submodules install env \
	build typecheck test \
	contracts-build contracts-test contracts-fmt contracts-fmt-check contracts-sizes \
	dev-api dev-web check clean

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

clean: ## Remove build output (dist, .next, Foundry out and cache).
	rm -rf apps/api/dist packages/shared/dist apps/web/.next
	forge clean --root $(CONTRACTS)
