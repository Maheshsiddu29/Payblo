import { LockStatus } from "./lock-status";

/**
 * Waits for a lock transaction's receipt, then sends the customer to the
 * order it created. The hash is in the URL, so a refresh resumes here.
 *
 * Inputs:
 *   params - The transaction hash.
 *
 * Returns:
 *   The waiting page.
 *
 * Errors: None.
 */
export default async function LockPage({ params }: { params: Promise<{ hash: string }> }) {
  const { hash } = await params;
  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <h1 className="text-2xl font-semibold tracking-tight">Locking your payout</h1>
      <LockStatus
        hash={hash}
        rpcUrl={process.env.NEXT_PUBLIC_CHAIN_RPC_URL ?? ""}
        explorerTxUrl={process.env.NEXT_PUBLIC_EXPLORER_TX_URL ?? "https://hashscan.io/testnet/transaction/"}
      />
    </main>
  );
}
