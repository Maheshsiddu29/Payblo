/**
 * Writes the public deployment manifest after a real deployment.
 *
 *   node --env-file=../../.env src/chain/write-manifest.ts
 *
 * Everything in the manifest comes from the Foundry broadcast record of an
 * actual deployment or from a live read of the chain or the Hedera mirror
 * node, and is cross-checked on chain before it is written. Nothing is
 * filled in: a value that does not exist yet (an HCS topic not created, a
 * settler not registered) is written as null or false. Private keys are
 * read only to derive addresses and are never written or printed.
 *
 * Reads CHAIN_RPC_URL and CHAIN_ID; SETTLER_<NAME>_PRIVATE_KEY for each
 * settler; SWAP_PRIVATE_KEY for the treasury; HEDERA_OPERATOR_ID and
 * HCS_TOPIC_ID when set. Refuses to run when there is no broadcast record:
 * a dry run is not a deployment.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { http, createPublicClient } from "viem";
import type { Abi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, PROTOCOL_NAME, PROTOCOL_VERSION, QUOTE_TYPE_STRING, ATTESTATION_TYPE_STRING, parseAddress } from "@payblo/shared";
import { agentIdFor } from "./vault.ts";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
const SETTLER_NAMES = ["alpha", "beta", "gamma"] as const;
const MIRROR_NODE = "https://testnet.mirrornode.hedera.com";
const HEDERA_TESTNET_CHAIN_ID = 296n;

const VAULT_ABI = [
  { type: "function", name: "registry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "settlementToken", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "coordinator", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "attestor", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const REGISTRY_ABI = [
  { type: "function", name: "vault", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "isRegistered", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "isActive", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "totalBondOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "availableBond", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "agentAccount", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] },
] as const;

/** One transaction as Foundry's broadcast record stores it. */
type BroadcastTx = {
  hash: string;
  transactionType: string;
  contractName: string | null;
  contractAddress: string | null;
  function: string | null;
};

/** One receipt as Foundry's broadcast record stores it. */
type BroadcastReceipt = { transactionHash: string; blockNumber: string; status: string };

/**
 * Reads an optional environment value.
 *
 * Inputs:
 *   name - Variable name.
 *
 * Returns:
 *   The trimmed value, or null when unset or empty.
 *
 * Errors: None.
 */
function optionalEnv(name: string): string | null {
  const value = (process.env[name] ?? "").trim();
  return value.length === 0 ? null : value;
}

/**
 * Derives the address a private key in the environment controls.
 *
 * Inputs:
 *   name - Variable holding the key.
 *
 * Returns:
 *   The address, or null when the variable is unset.
 *
 * Errors:
 *   Error - If the value is not 32 bytes of hex. The value is not printed.
 */
function addressOfKey(name: string): Address | null {
  const text = optionalEnv(name);
  if (text === null) return null;
  const key = (text.startsWith("0x") ? text : `0x${text}`) as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`${name} must be 32 bytes of hex`);
  return parseAddress(privateKeyToAccount(key).address);
}

/**
 * Builds and writes the manifest.
 *
 * Inputs: none. Flags: --broadcast-file to read another Foundry record,
 * --out to write elsewhere. Both default to the real Hedera testnet paths.
 *
 * Returns: nothing. Prints the path written.
 *
 * Errors:
 *   Error - If there is no broadcast record, a deployment transaction did
 *   not succeed, the endpoint serves another chain, or any on-chain
 *   cross-check fails. Nothing is written then. Exits 1.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { "broadcast-file": { type: "string" }, out: { type: "string" } },
  });
  const rpcUrl = optionalEnv("CHAIN_RPC_URL");
  const chainIdText = optionalEnv("CHAIN_ID");
  if (rpcUrl === null || chainIdText === null) throw new Error("CHAIN_RPC_URL and CHAIN_ID must be set");
  const chainId = BigInt(chainIdText);
  const broadcastFile =
    values["broadcast-file"] ?? join(REPO, "contracts", "broadcast", "Deploy.s.sol", chainId.toString(), "run-latest.json");
  if (!existsSync(broadcastFile)) {
    throw new Error(`No broadcast record at ${broadcastFile}. A dry run is not a deployment; run the broadcast first.`);
  }
  const out = values.out ?? join(REPO, "deployments", chainId === HEDERA_TESTNET_CHAIN_ID ? "hedera-testnet.json" : `chain-${chainId}.json`);

  const record = JSON.parse(readFileSync(broadcastFile, "utf8")) as {
    transactions: BroadcastTx[];
    receipts: BroadcastReceipt[];
    chain: number;
  };
  if (BigInt(record.chain) !== chainId) throw new Error(`Broadcast record is for chain ${record.chain}, not ${chainId}`);
  const receiptOf = (hash: string): BroadcastReceipt => {
    const receipt = record.receipts.find((r) => r.transactionHash.toLowerCase() === hash.toLowerCase());
    if (receipt === undefined) throw new Error(`Broadcast record has no receipt for ${hash}`);
    if (BigInt(receipt.status) !== 1n) throw new Error(`Deployment transaction ${hash} did not succeed`);
    return receipt;
  };
  const created = (name: string) => {
    const tx = record.transactions.find((t) => t.transactionType === "CREATE" && t.contractName === name);
    if (tx === undefined || tx.contractAddress === null) throw new Error(`Broadcast record has no ${name} deployment`);
    const receipt = receiptOf(tx.hash);
    return { address: parseAddress(tx.contractAddress), txHash: tx.hash, blockNumber: BigInt(receipt.blockNumber) };
  };
  const registry = created("SettlerRegistry");
  const vault = created("SettlementVault");
  const setVaultTx = record.transactions.find((t) => t.transactionType === "CALL" && (t.function ?? "").startsWith("setVault"));
  if (setVaultTx === undefined) throw new Error("Broadcast record has no setVault call");
  const setVaultReceipt = receiptOf(setVaultTx.hash);

  const client = createPublicClient({ transport: http(rpcUrl) });
  const served = BigInt(await client.getChainId());
  if (served !== chainId) throw new Error(`CHAIN_RPC_URL serves chain ${served}, but CHAIN_ID is ${chainId}`);
  const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = []) =>
    client.readContract({ address, abi, functionName, args } as Parameters<typeof client.readContract>[0]) as Promise<T>;

  for (const contract of [registry, vault]) {
    const code = await client.getCode({ address: contract.address });
    if (code === undefined || code === "0x") throw new Error(`No contract code at ${contract.address}`);
  }
  const [linkedRegistry, linkedVault, token, owner, coordinator, attestor] = await Promise.all([
    read<string>(vault.address, VAULT_ABI, "registry"),
    read<string>(registry.address, REGISTRY_ABI, "vault"),
    read<string>(vault.address, VAULT_ABI, "settlementToken"),
    read<string>(vault.address, VAULT_ABI, "owner"),
    read<string>(vault.address, VAULT_ABI, "coordinator"),
    read<string>(vault.address, VAULT_ABI, "attestor"),
  ]);
  if (parseAddress(linkedRegistry) !== registry.address || parseAddress(linkedVault) !== vault.address) {
    throw new Error("Vault and registry are not wired to each other on chain");
  }
  for (const [name, expected, actual] of [
    ["coordinator", addressOfKey("COORDINATOR_PRIVATE_KEY"), coordinator],
    ["attestor", addressOfKey("ATTESTOR_PRIVATE_KEY"), attestor],
  ] as const) {
    if (expected !== null && expected !== parseAddress(actual)) {
      throw new Error(`The vault's ${name} is ${actual}, but the key in .env controls ${expected}`);
    }
  }

  const settlers = [];
  for (const name of SETTLER_NAMES) {
    const account = addressOfKey(`SETTLER_${name.toUpperCase()}_PRIVATE_KEY`);
    if (account === null) continue;
    const agentId = agentIdFor(name);
    const [registered, active, totalBond, availableBond, idOwner] = await Promise.all([
      read<boolean>(registry.address, REGISTRY_ABI, "isRegistered", [account]),
      read<boolean>(registry.address, REGISTRY_ABI, "isActive", [account]),
      read<bigint>(registry.address, REGISTRY_ABI, "totalBondOf", [account]),
      read<bigint>(registry.address, REGISTRY_ABI, "availableBond", [account]),
      read<string>(registry.address, REGISTRY_ABI, "agentAccount", [agentId]),
    ]);
    settlers.push({
      name,
      account,
      agentId,
      registered: registered && parseAddress(idOwner) === account,
      active,
      totalBondUsdc: totalBond.toString(),
      availableBondUsdc: availableBond.toString(),
    });
  }

  let hcs: Record<string, unknown> | null = null;
  const topicId = optionalEnv("HCS_TOPIC_ID");
  const operatorId = optionalEnv("HEDERA_OPERATOR_ID");
  if (topicId !== null || operatorId !== null) {
    let topic: Record<string, unknown> | null = null;
    if (topicId !== null) {
      const response = await fetch(`${MIRROR_NODE}/api/v1/topics/${topicId}`);
      if (!response.ok) throw new Error(`Mirror node has no topic ${topicId} (HTTP ${response.status})`);
      const body = (await response.json()) as { memo?: string; submit_key?: unknown; created_timestamp?: string; deleted?: boolean };
      if (body.deleted === true) throw new Error(`Topic ${topicId} is deleted`);
      topic = {
        topicId,
        memo: body.memo ?? null,
        submitKeyRequired: body.submit_key !== null && body.submit_key !== undefined,
        createdTimestamp: body.created_timestamp ?? null,
        hashscan: `https://hashscan.io/testnet/topic/${topicId}`,
      };
    }
    hcs = { network: "testnet", operatorAccountId: operatorId, topic };
  }

  const treasury = addressOfKey("SWAP_PRIVATE_KEY");
  const explorer = chainId === HEDERA_TESTNET_CHAIN_ID ? "https://hashscan.io/testnet" : null;
  const manifest = {
    network: chainId === HEDERA_TESTNET_CHAIN_ID ? "hedera-testnet" : `chain-${chainId}`,
    chainId: chainId.toString(),
    generatedAt: new Date().toISOString(),
    source: "Foundry broadcast record and live chain reads; cross-checked on chain",
    contracts: {
      settlerRegistry: {
        address: registry.address,
        deployTx: registry.txHash,
        block: registry.blockNumber.toString(),
        explorer: explorer === null ? null : `${explorer}/contract/${registry.address}`,
      },
      settlementVault: {
        address: vault.address,
        deployTx: vault.txHash,
        block: vault.blockNumber.toString(),
        explorer: explorer === null ? null : `${explorer}/contract/${vault.address}`,
      },
      setVaultTx: setVaultTx.hash,
      setVaultBlock: BigInt(setVaultReceipt.blockNumber).toString(),
      settlementToken: parseAddress(token),
      vaultStartBlock: vault.blockNumber.toString(),
    },
    roles: {
      owner: parseAddress(owner),
      coordinator: parseAddress(coordinator),
      attestor: parseAddress(attestor),
    },
    signing: {
      eip712Domain: {
        name: PROTOCOL_NAME,
        version: PROTOCOL_VERSION,
        chainId: chainId.toString(),
        verifyingContract: vault.address,
      },
      quoteType: QUOTE_TYPE_STRING,
      attestationType: ATTESTATION_TYPE_STRING,
      note: "Each settler signs Quote with its own key. Keys stay with the agent runtime and never reach the model or the browser.",
    },
    settlers,
    hcs,
    treasury:
      treasury === null
        ? null
        : {
            address: treasury,
            chains: ["hedera-testnet (296)", "sepolia (11155111)"],
            note: "Same address on both chains; inventories are funded separately.",
          },
  };

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`Wrote ${out}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
