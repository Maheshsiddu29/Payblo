"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { type EIP1193Provider, createWalletClient, custom } from "viem";
import type { IntentView } from "../lib/api";
import { RISK_PREFERENCE_CODE, VAULT_LOCK_ABI } from "../lib/vault";

/**
 * Locks an intent in the vault from the customer's own wallet.
 *
 * Refuses before asking for a signature when no vault is deployed, when the
 * wallet is on another chain, or when the connected account is not the
 * intent's owner (the vault would revert, and the API would refuse to match
 * the order). Once the transaction is sent it moves to /lock/[hash], so a
 * refresh resumes waiting for the receipt instead of offering a second lock.
 *
 * Inputs:
 *   intent - The intent to lock.
 *   vaultAddress - Deployed SettlementVault, or "" when none is deployed.
 *   chainId - Chain the vault is on.
 *
 * Returns:
 *   The lock button and any refusal or error.
 *
 * Errors: None. Failures are shown inline.
 */
export function LockButton({
  intent,
  vaultAddress,
  chainId,
}: {
  intent: IntentView;
  vaultAddress: string;
  chainId: number;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!/^0x[0-9a-fA-F]{40}$/.test(vaultAddress)) {
    return (
      <p className="mt-6 rounded bg-amber-50 p-3 text-sm text-amber-900">
        The vault is not deployed on this environment yet, so this intent cannot be locked. Nothing
        has been debited.
      </p>
    );
  }

  /**
   * Asks the wallet to sign createAndLockOrder and moves to the receipt page.
   *
   * Inputs: none.
   *
   * Returns: nothing.
   *
   * Errors: None thrown. Refusals and wallet errors are shown inline.
   */
  async function lock(): Promise<void> {
    setError(null);
    const provider = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
    if (provider === undefined) {
      setError("No browser wallet found. Install one and import the demo customer account.");
      return;
    }
    setBusy(true);
    try {
      const wallet = createWalletClient({ transport: custom(provider) });
      const [account] = await wallet.requestAddresses();
      if (account === undefined || account.toLowerCase() !== intent.ownerAddress.toLowerCase()) {
        setError(`Connect ${intent.ownerAddress}; this intent belongs to that account.`);
        return;
      }
      const walletChain = await wallet.getChainId();
      if (walletChain !== chainId) {
        setError(`Switch your wallet to chain ${chainId} (Hedera testnet).`);
        return;
      }
      const hash = await wallet.writeContract({
        account,
        chain: null,
        address: vaultAddress as `0x${string}`,
        abi: VAULT_LOCK_ABI,
        functionName: "createAndLockOrder",
        args: [
          {
            intentId: intent.intentId,
            owner: intent.ownerAddress,
            recipientCommitment: intent.recipientCommitment,
            settlementAsset: intent.settlementAsset,
            maxDebitUsdc: BigInt(intent.maxDebitUsdc),
            maxFeeUsdc: BigInt(intent.maxFeeUsdc),
            minInrPaise: BigInt(intent.minInrPaise),
            riskPreference: RISK_PREFERENCE_CODE[intent.riskPreference],
            deadline: BigInt(intent.deadlineSeconds),
          },
        ],
      });
      router.push(`/lock/${hash}`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message.split("\n")[0] ?? "The wallet refused." : "The wallet refused.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-6">
      <button
        type="button"
        onClick={() => void lock()}
        disabled={busy}
        className="rounded bg-zinc-950 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {busy ? "Waiting for your wallet…" : "Lock in vault"}
      </button>
      {error === null ? null : (
        <p role="alert" className="mt-3 rounded bg-red-50 p-3 text-sm text-red-800">
          {error}
        </p>
      )}
    </div>
  );
}
