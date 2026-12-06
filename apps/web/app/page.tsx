import Link from "next/link";

/**
 * Landing page for the current Payblo build.
 *
 * Inputs: none.
 *
 * Returns:
 *   A description of Payblo, what this build does, and what it does not.
 *
 * Errors: None.
 */
export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-16">
      <p className="text-sm font-medium tracking-wide text-zinc-500">Hedera testnet demo</p>
      <h1 className="mt-3 text-4xl font-semibold tracking-tight">Payblo</h1>
      <p className="mt-4 text-lg leading-relaxed text-zinc-700">
        Agents compete to settle cross-border payouts through a shared on-chain
        vault. This demo pays USDC to INR on testnet. No real rupees move.
      </p>
      <dl className="mt-10 space-y-5 text-sm leading-6 text-zinc-700">
        <div>
          <dt className="font-medium text-zinc-950">Working in this build</dt>
          <dd>
            Payout intents with exact limits, locking USDC in the vault from your
            own wallet, an order timeline read from the chain, and Cashfree
            sandbox payouts with signed attestations. Receipts are published to
            Hedera Consensus Service when a topic is configured.
          </dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-950">Not connected yet</dt>
          <dd>
            The live settler auction. Until it is, an order waits in LOCKED until
            a quote is assigned. If the API runs the Cashfree simulator, every
            payout it reports is labeled as simulated.
          </dd>
        </div>
      </dl>
      <p className="mt-10">
        <Link
          href="/pay"
          className="inline-block rounded bg-zinc-950 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-800"
        >
          Start a payout
        </Link>
      </p>
      <p className="mt-10 text-sm text-zinc-500">
        <a
          className="underline decoration-zinc-300 underline-offset-4 hover:text-zinc-800"
          href="https://github.com/Maheshsiddu29/Payblo"
        >
          Maheshsiddu29/Payblo
        </a>
      </p>
    </main>
  );
}
