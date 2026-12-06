import { http, createPublicClient } from "viem";
import type { PublicClient } from "viem";
import { ProtocolCode, ProtocolError } from "@payblo/shared";

/**
 * Opens a read-only client and confirms the endpoint serves the chain we mean.
 *
 * The chain id is read from the endpoint rather than taken from
 * configuration. A URL that points at the wrong network is the cheapest way
 * to send a transaction to the wrong place, and it is silent unless checked.
 *
 * Inputs:
 *   rpcUrl - JSON-RPC endpoint. Never logged.
 *   expectedChainId - Chain the caller requires, for example 11155111 for
 *   Sepolia or 296 for Hedera testnet.
 *
 * Returns:
 *   A public client bound to that endpoint.
 *
 * Errors:
 *   ProtocolError INVALID_POLICY - If the endpoint reports a different chain
 *   id. The message names both ids and not the URL.
 *   Error - If the endpoint could not be reached.
 */
export async function createVerifiedClient(
  rpcUrl: string,
  expectedChainId: bigint,
): Promise<PublicClient> {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const actual = BigInt(await client.getChainId());
  if (actual !== expectedChainId) {
    throw new ProtocolError(
      ProtocolCode.INVALID_POLICY,
      `Endpoint serves chain ${actual}, but ${expectedChainId} was required`,
    );
  }
  return client;
}

/** Minimal ERC-20 reads a swap needs. */
export const ERC20_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }],
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }],
  },
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }],
  },
] as const;

/**
 * Reads a token's symbol and decimals so an amount is never misread.
 *
 * Decimals are never assumed. Sepolia USDC is 6 and WHBAR on Hedera is 8, so
 * treating either as 18 would be wrong by many orders of magnitude.
 *
 * Inputs:
 *   client - Verified public client.
 *   token - ERC-20 address.
 *
 * Returns:
 *   symbol - The token's reported symbol.
 *   decimals - The token's reported decimals.
 *
 * Errors:
 *   Error - If the address does not answer the ERC-20 calls.
 */
export async function readTokenFacts(
  client: PublicClient,
  token: `0x${string}`,
): Promise<{ symbol: string; decimals: number }> {
  const [symbol, decimals] = await Promise.all([
    client.readContract({ address: token, abi: ERC20_ABI, functionName: "symbol" }),
    client.readContract({ address: token, abi: ERC20_ABI, functionName: "decimals" }),
  ]);
  return { symbol, decimals: Number(decimals) };
}

/**
 * Reads how much of a token a spender may move on an owner's behalf.
 *
 * Inputs:
 *   client - Verified public client.
 *   token - ERC-20 address.
 *   owner - Account that holds the tokens.
 *   spender - Account that would move them, normally the router.
 *
 * Returns:
 *   The allowance in the token's native units.
 *
 * Errors:
 *   Error - If the address does not answer allowance().
 */
export async function readAllowance(
  client: PublicClient,
  token: `0x${string}`,
  owner: `0x${string}`,
  spender: `0x${string}`,
): Promise<bigint> {
  return client.readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [owner, spender],
  });
}
