/**
 * Registers, bonds and activates one settler agent. Dry run by default.
 *
 *   node --env-file=../../.env src/chain/register-settler.ts \
 *     --settler alpha --bond 20000000 --ens alpha.payblo.eth [--broadcast]
 *
 * Reads CHAIN_RPC_URL, CHAIN_ID and VAULT_ADDRESS (the API's own settings)
 * and SETTLER_<NAME>_PRIVATE_KEY from the environment. The key is never
 * printed. The registry and the bond token are read from the vault, so
 * they cannot be mistyped. Every step is skipped when the chain already
 * shows it done, so a rerun after a partial failure finishes the job
 * without repeating anything:
 *
 *   1. Hedera only: associate the bond token (an HTS token) with the account.
 *   2. registerAgent(agentId, ensNamehash, account).
 *   3. approve the registry for the missing bond.
 *   4. depositBond(missing bond).
 *   5. setActive(true). Without it every assignment reverts SettlerInactive.
 *
 * The ENS name is recorded as a namehash only. Its ownership is not
 * verified here; that is AI06's job.
 */
import { parseArgs } from "node:util";
import { http, createPublicClient, createWalletClient, namehash } from "viem";
import type { Abi, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { type Address, parseAddress } from "@payblo/shared";
import { agentIdFor } from "./vault.ts";

/** Hedera testnet's EVM chain id. HTS tokens there need an association first. */
const HEDERA_TESTNET_CHAIN_ID = 296n;

const VAULT_ABI = [
  { type: "function", name: "registry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "settlementToken", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const REGISTRY_ABI = [
  { type: "function", name: "isRegistered", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "isActive", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "availableBond", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "totalBondOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "agentAccount", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "address" }] },
  {
    type: "function",
    name: "registerAgent",
    stateMutability: "nonpayable",
    inputs: [{ type: "bytes32" }, { type: "bytes32" }, { type: "address" }],
    outputs: [],
  },
  { type: "function", name: "depositBond", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] },
  { type: "function", name: "setActive", stateMutability: "nonpayable", inputs: [{ type: "bool" }], outputs: [] },
] as const;

const TOKEN_ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [{ type: "address" }, { type: "address" }],
    outputs: [{ type: "uint256" }],
  },
  {
    type: "function",
    name: "approve",
    stateMutability: "nonpayable",
    inputs: [{ type: "address" }, { type: "uint256" }],
    outputs: [{ type: "bool" }],
  },
  // HIP-719 functions every HTS token exposes at its EVM address. Both act
  // for msg.sender, so isAssociated is read with the settler as caller.
  { type: "function", name: "isAssociated", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "associate", stateMutability: "nonpayable", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/**
 * Reads a required environment value.
 *
 * Inputs:
 *   name - Variable name.
 *
 * Returns:
 *   The trimmed value.
 *
 * Errors:
 *   Error - If it is unset or empty.
 */
function env(name: string): string {
  const value = (process.env[name] ?? "").trim();
  if (value.length === 0) throw new Error(`${name} is not set`);
  return value;
}

/**
 * Sends one call from the settler and waits for it to succeed.
 *
 * Inputs:
 *   wallet - The settler's wallet client.
 *   client - Public client on the same chain.
 *   address - Contract to call.
 *   abi - Its ABI.
 *   functionName - Function name.
 *   args - Arguments.
 *
 * Returns:
 *   The transaction hash.
 *
 * Errors:
 *   Error - If the transaction reverted. It is not resent: rerun the
 *   command, which skips every step the chain already shows done.
 */
async function send(
  wallet: ReturnType<typeof createWalletClient>,
  client: PublicClient,
  address: Address,
  abi: Abi,
  functionName: string,
  args: readonly unknown[],
): Promise<`0x${string}`> {
  const hash = await wallet.writeContract({
    address,
    abi,
    functionName,
    args,
    chain: null,
    account: wallet.account ?? null,
  } as Parameters<typeof wallet.writeContract>[0]);
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") {
    throw new Error(`${functionName} reverted in transaction ${hash}; rerun to continue from the chain's state`);
  }
  return hash;
}

/**
 * Plans, and with --broadcast performs, one settler's setup.
 *
 * Inputs: none. Reads flags and environment as described above.
 *
 * Returns: nothing. Prints the plan, and with --broadcast each sent
 * transaction and the final bond state, as JSON.
 *
 * Errors:
 *   Error - If a flag or setting is missing or invalid, the endpoint serves
 *   another chain, the agent id belongs to another account, the account
 *   lacks the bond tokens, or a transaction reverted. Exits 1.
 */
async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      settler: { type: "string" },
      bond: { type: "string" },
      ens: { type: "string" },
      broadcast: { type: "boolean", default: false },
    },
  });
  const name = (values.settler ?? "").trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) throw new Error("--settler must be a short lowercase name, e.g. alpha");
  if (!/^\d+$/.test(values.bond ?? "")) throw new Error("--bond must be a whole number of bond-token base units");
  const targetBond = BigInt(values.bond as string);
  const ensName = (values.ens ?? "").trim();
  if (ensName.length === 0 || !ensName.includes(".")) throw new Error("--ens must be an ENS name, e.g. alpha.payblo.eth");

  const keyText = env(`SETTLER_${name.toUpperCase()}_PRIVATE_KEY`);
  const key = (keyText.startsWith("0x") ? keyText : `0x${keyText}`) as `0x${string}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error(`SETTLER_${name.toUpperCase()}_PRIVATE_KEY must be 32 bytes of hex`);
  const account = privateKeyToAccount(key);
  const settler = parseAddress(account.address);

  const rpcUrl = env("CHAIN_RPC_URL");
  const chainId = BigInt(env("CHAIN_ID"));
  const vault = parseAddress(env("VAULT_ADDRESS"));
  const client = createPublicClient({ transport: http(rpcUrl) });
  const served = BigInt(await client.getChainId());
  if (served !== chainId) throw new Error(`CHAIN_RPC_URL serves chain ${served}, but CHAIN_ID is ${chainId}`);

  const read = <T>(address: Address, abi: Abi, functionName: string, args: readonly unknown[] = [], from?: Address) =>
    client.readContract({ address, abi, functionName, args, account: from } as Parameters<typeof client.readContract>[0]) as Promise<T>;

  const registry = parseAddress(await read<string>(vault, VAULT_ABI, "registry"));
  const token = parseAddress(await read<string>(vault, VAULT_ABI, "settlementToken"));
  const agentId = agentIdFor(name);
  const ensNamehash = namehash(ensName);
  const hedera = chainId === HEDERA_TESTNET_CHAIN_ID;

  const state = async () => {
    const [native, tokenBalance, allowance, registered, active, available, total, idOwner, associated] = await Promise.all([
      client.getBalance({ address: settler }),
      read<bigint>(token, TOKEN_ABI, "balanceOf", [settler]),
      read<bigint>(token, TOKEN_ABI, "allowance", [settler, registry]),
      read<boolean>(registry, REGISTRY_ABI, "isRegistered", [settler]),
      read<boolean>(registry, REGISTRY_ABI, "isActive", [settler]),
      read<bigint>(registry, REGISTRY_ABI, "availableBond", [settler]),
      read<bigint>(registry, REGISTRY_ABI, "totalBondOf", [settler]),
      read<string>(registry, REGISTRY_ABI, "agentAccount", [agentId]),
      hedera ? read<boolean>(token, TOKEN_ABI, "isAssociated", [], settler) : Promise.resolve(true),
    ]);
    return { native, tokenBalance, allowance, registered, active, available, total, idOwner: parseAddress(idOwner), associated };
  };

  const before = await state();
  const zero = parseAddress("0x0000000000000000000000000000000000000000");
  if (before.idOwner !== zero && before.idOwner !== settler) {
    throw new Error(`Agent id for "${name}" is already registered to ${before.idOwner}`);
  }
  const missingBond = targetBond > before.total ? targetBond - before.total : 0n;
  const steps = [
    ...(before.associated ? [] : ["associate bond token (HTS)"]),
    ...(before.registered ? [] : ["registerAgent"]),
    ...(missingBond > 0n && before.allowance < missingBond ? [`approve registry for ${missingBond}`] : []),
    ...(missingBond > 0n ? [`depositBond ${missingBond}`] : []),
    ...(before.active ? [] : ["setActive(true)"]),
  ];
  const summary = {
    settler: name,
    account: settler,
    agentId,
    ensName,
    ensNamehash,
    chainId: chainId.toString(),
    vault,
    registry,
    bondToken: token,
    targetBond: targetBond.toString(),
    before: {
      nativeBalanceWei: before.native.toString(),
      bondTokenBalance: before.tokenBalance.toString(),
      associated: before.associated,
      registered: before.registered,
      active: before.active,
      totalBond: before.total.toString(),
    },
    steps,
  };

  if (!values.broadcast) {
    const blockers = [
      ...(before.native === 0n ? ["account has no native balance for gas"] : []),
      ...(missingBond > 0n && before.associated && before.tokenBalance < missingBond
        ? [`account holds ${before.tokenBalance} bond-token units, needs ${missingBond}`]
        : []),
      ...(!before.associated ? ["after association, fund the account with the bond token before depositing"] : []),
    ];
    console.log(JSON.stringify({ mode: "DRY RUN: nothing signed or sent", ...summary, blockers }, null, 2));
    return;
  }

  if (steps.length === 0) {
    console.log(JSON.stringify({ mode: "NOTHING TO DO", ...summary }, null, 2));
    return;
  }
  const wallet = createWalletClient({ account, transport: http(rpcUrl) });
  const sent: Array<{ step: string; txHash: string }> = [];
  if (!before.associated) {
    sent.push({ step: "associate", txHash: await send(wallet, client, token, TOKEN_ABI, "associate", []) });
  }
  if (!before.registered) {
    sent.push({
      step: "registerAgent",
      txHash: await send(wallet, client, registry, REGISTRY_ABI, "registerAgent", [agentId, ensNamehash, settler]),
    });
  }
  if (missingBond > 0n) {
    const balance = await read<bigint>(token, TOKEN_ABI, "balanceOf", [settler]);
    if (balance < missingBond) {
      throw new Error(`Account holds ${balance} bond-token units but needs ${missingBond}; fund it and rerun`);
    }
    if (before.allowance < missingBond) {
      sent.push({ step: "approve", txHash: await send(wallet, client, token, TOKEN_ABI, "approve", [registry, missingBond]) });
    }
    sent.push({ step: "depositBond", txHash: await send(wallet, client, registry, REGISTRY_ABI, "depositBond", [missingBond]) });
  }
  if (!before.active) {
    sent.push({ step: "setActive", txHash: await send(wallet, client, registry, REGISTRY_ABI, "setActive", [true]) });
  }
  const after = await state();
  console.log(
    JSON.stringify(
      {
        mode: "SENT",
        ...summary,
        sent,
        confirmed: {
          registered: after.registered,
          active: after.active,
          totalBond: after.total.toString(),
          availableBond: after.available.toString(),
        },
      },
      null,
      2,
    ),
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
