"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { createPublicClient, http, parseEventLogs } from "viem";
import { VAULT_LOCK_ABI } from "../../lib/vault";

/**
 * Polls for a lock transaction's receipt and redirects to its order.
 *
 * Inputs:
 *   hash - Transaction hash from the URL.
 *   rpcUrl - Public chain RPC URL (no secret).
 *   explorerTxUrl - Explorer prefix for transaction links.
 *
 * Returns:
 *   Waiting, reverted or error state, with an explorer link.
 *
 * Errors: None. Failures are shown inline.
 */
export function LockStatus({
  hash,
  rpcUrl,
  explorerTxUrl,
}: {
  hash: string;
  rpcUrl: string;
  explorerTxUrl: string;
}) {
  const router = useRouter();
  const [status, setStatus] = useState<string>("Waiting for the transaction to be mined…");

  useEffect(() => {
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      setStatus("That is not a transaction hash.");
      return;
    }
    if (rpcUrl.length === 0) {
      setStatus("NEXT_PUBLIC_CHAIN_RPC_URL is not configured, so the receipt cannot be read here.");
      return;
    }
    let cancelled = false;
    const client = createPublicClient({ transport: http(rpcUrl) });
    client
      .waitForTransactionReceipt({ hash: hash as `0x${string}` })
      .then((receipt) => {
        if (cancelled) return;
        if (receipt.status === "reverted") {
          setStatus("The vault rejected this lock. Nothing was debited.");
          return;
        }
        const [consumed] = parseEventLogs({
          abi: VAULT_LOCK_ABI,
          eventName: "IntentConsumed",
          logs: receipt.logs,
        });
        if (consumed === undefined) {
          setStatus("The transaction was mined but created no order.");
          return;
        }
        router.replace(`/orders/${consumed.args.orderId}`);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setStatus(error instanceof Error ? error.message.split("\n")[0] ?? "Error" : "Error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [hash, rpcUrl, router]);

  return (
    <div className="mt-4 space-y-3 text-sm">
      <p>{status}</p>
      <p>
        <a className="underline underline-offset-4" href={`${explorerTxUrl}${hash}`}>
          View the transaction
        </a>
      </p>
    </div>
  );
}
