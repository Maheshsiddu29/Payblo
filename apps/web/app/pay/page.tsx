import { randomUUID } from "node:crypto";
import Link from "next/link";
import { connection } from "next/server";
import { PayForm } from "./pay-form";

/**
 * The payout page: collects an intent, shows the exact authorization, and
 * lets the customer lock it from their own wallet.
 *
 * Rendered per request, so each visit gets a fresh idempotency key; a
 * resubmission of the same rendered form replays one intent instead of
 * creating a second.
 *
 * Inputs: none.
 *
 * Returns:
 *   The payout workflow.
 *
 * Errors: None.
 */
export default async function PayPage() {
  await connection();
  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <p className="text-sm text-zinc-500">
        <Link href="/" className="underline underline-offset-4">
          Payblo
        </Link>{" "}
        · Testnet demo. No real rupees move.
      </p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight">Send a payout</h1>
      <p className="mt-3 text-zinc-700">
        Set your budget, the most you will pay in fees, and the least INR the recipient must
        receive. Nothing is locked until you review the authorization and sign it in your wallet.
      </p>
      <PayForm
        idempotencyKey={randomUUID()}
        vaultAddress={process.env.NEXT_PUBLIC_VAULT_ADDRESS ?? ""}
        chainId={Number.parseInt(process.env.NEXT_PUBLIC_CHAIN_ID ?? "296", 10)}
      />
    </main>
  );
}
