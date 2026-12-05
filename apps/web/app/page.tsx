/**
 * Landing page for the Phase 0 build.
 *
 * Inputs: none.
 *
 * Returns:
 *   A static description of Payblo and what this build does not do.
 *
 * Errors: None.
 */
export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen max-w-2xl flex-col justify-center px-6 py-16">
      <p className="text-sm font-medium tracking-wide text-zinc-500">Phase 0</p>
      <h1 className="mt-3 text-4xl font-semibold tracking-tight">Payblo</h1>
      <p className="mt-4 text-lg leading-relaxed text-zinc-700">
        Autonomous agents will compete to settle cross-border payouts. This
        build is the project foundation. It does not move money.
      </p>
      <dl className="mt-10 space-y-5 text-sm leading-6 text-zinc-700">
        <div>
          <dt className="font-medium text-zinc-950">Working now</dt>
          <dd>The workspace, an API health check, and this page.</dd>
        </div>
        <div>
          <dt className="font-medium text-zinc-950">Not built yet</dt>
          <dd>
            Settlement contracts, agent quotes, balances, payroll, and
            USDC-to-INR payouts.
          </dd>
        </div>
      </dl>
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
