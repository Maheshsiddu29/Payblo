import Link from "next/link";
import { ApiError, type OrderView, getOrder } from "../../lib/api";
import { INR_DECIMALS, USDC_DECIMALS, fromBaseUnits } from "../../lib/money";
import { AutoRefresh } from "./auto-refresh";

const FINAL_STATES = new Set(["SETTLED", "CANCELLED"]);
const STEPS = ["LOCKED", "ASSIGNED", "PAYING", "RECONCILING", "SETTLED"] as const;

/**
 * One order's status timeline, from the API's persisted projection of the
 * chain. Every value shown comes from the API; nothing is filled in. An
 * unknown provider outcome is shown amber and stays locked; a final failure
 * is shown only when the vault recorded a verified one.
 *
 * Inputs:
 *   params - The order id.
 *
 * Returns:
 *   The timeline, a not-yet-observed state, or an error.
 *
 * Errors: None. API failures are shown, not thrown.
 */
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const explorer = process.env.NEXT_PUBLIC_EXPLORER_TX_URL ?? "https://hashscan.io/testnet/transaction/";

  let view: OrderView | null;
  try {
    view = await getOrder(id);
  } catch (error) {
    const message = error instanceof ApiError ? `${error.code}: ${error.message}` : "The order could not be read.";
    return (
      <Shell id={id}>
        <p role="alert" className="mt-6 rounded bg-red-50 p-3 text-sm text-red-800">
          {message}
        </p>
        <AutoRefresh active />
      </Shell>
    );
  }

  if (view === null || view.order === null) {
    return (
      <Shell id={id}>
        <p className="mt-6 rounded bg-zinc-50 p-3 text-sm text-zinc-700">
          The chain observer has not recorded this order yet. This page refreshes on its own.
        </p>
        <AutoRefresh active />
      </Shell>
    );
  }

  const order = view.order;
  // A final failure got as far as reconciliation; the timeline stops there.
  const stepIndex =
    order.state === "FINAL_FAILED" ? STEPS.indexOf("RECONCILING") : STEPS.indexOf(order.state as (typeof STEPS)[number]);
  const final = FINAL_STATES.has(order.state);

  return (
    <Shell id={id}>
      <AutoRefresh active={!final} />
      <StateBanner state={order.state} providerStatus={order.providerStatus} verified={order.terminalFailureVerified} />

      <ol className="mt-6 space-y-2 text-sm">
        {STEPS.map((step, index) => (
          <li key={step} className="flex items-center gap-3">
            <span
              className={`h-2.5 w-2.5 rounded-full ${
                stepIndex >= index ? "bg-zinc-950" : "border border-zinc-300"
              }`}
            />
            <span className={stepIndex >= index ? "font-medium" : "text-zinc-400"}>{step}</span>
          </li>
        ))}
      </ol>

      <dl className="mt-8 grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
        <dt className="text-zinc-500">Budget</dt>
        <dd>{fromBaseUnits(view.intent.maxDebitUsdc, USDC_DECIMALS)} USDC</dd>
        <dt className="text-zinc-500">Fee cap</dt>
        <dd>{fromBaseUnits(view.intent.maxFeeUsdc, USDC_DECIMALS)} USDC</dd>
        <dt className="text-zinc-500">Minimum INR</dt>
        <dd>₹{fromBaseUnits(view.intent.minInrPaise, INR_DECIMALS)}</dd>
        <dt className="text-zinc-500">Attempt</dt>
        <dd>{order.attempt}</dd>
        <dt className="text-zinc-500">Settler</dt>
        <dd className="break-all font-mono text-xs">{order.settler ?? "not assigned"}</dd>
        <dt className="text-zinc-500">Provider status</dt>
        <dd>{order.providerStatus}</dd>
      </dl>

      {view.attempts.length > 0 ? (
        <section className="mt-8">
          <h2 className="text-sm font-semibold">Attempts</h2>
          <ul className="mt-2 space-y-1 text-sm">
            {view.attempts.map((attempt) => (
              <li key={attempt.attempt}>
                #{attempt.attempt} · {attempt.providerStatus} ·{" "}
                <span className="font-mono text-xs">{attempt.settler}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="mt-8">
        <h2 className="text-sm font-semibold">Chain receipts</h2>
        <ul className="mt-2 space-y-1 text-sm">
          {view.receipts.map((receipt) => (
            <li key={`${receipt.txHash}:${receipt.kind}`}>
              {receipt.kind} ·{" "}
              <a className="font-mono text-xs underline underline-offset-4" href={`${explorer}${receipt.txHash}`}>
                {receipt.txHash.slice(0, 18)}…
              </a>
            </li>
          ))}
        </ul>
      </section>
    </Shell>
  );
}

/**
 * Page frame shared by every order state.
 *
 * Inputs:
 *   id - Order id, shown in the heading.
 *   children - State-specific content.
 *
 * Returns:
 *   The framed page.
 *
 * Errors: None.
 */
function Shell({ id, children }: { id: string; children: React.ReactNode }) {
  return (
    <main className="mx-auto max-w-2xl px-6 py-12">
      <p className="text-sm text-zinc-500">
        <Link href="/pay" className="underline underline-offset-4">
          New payout
        </Link>{" "}
        · Testnet demo. No real rupees move.
      </p>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight">Order</h1>
      <p className="break-all font-mono text-xs text-zinc-500">{id}</p>
      {children}
    </main>
  );
}

/**
 * The one-line status banner, colored by how final the outcome is.
 *
 * Inputs:
 *   state - Order state.
 *   providerStatus - Payout provider status.
 *   verified - Whether a terminal failure was verified on chain.
 *
 * Returns:
 *   The banner.
 *
 * Errors: None.
 */
function StateBanner({
  state,
  providerStatus,
  verified,
}: {
  state: string;
  providerStatus: string;
  verified: boolean;
}) {
  if (state === "SETTLED") {
    return <p className="mt-6 rounded bg-green-50 p-3 text-sm text-green-900">Settled: the verified payout released the settler.</p>;
  }
  if (state === "FINAL_FAILED" && verified) {
    return <p className="mt-6 rounded bg-red-50 p-3 text-sm text-red-900">Confirmed failure: the payout provider verified it did not pay. Your funds are not spent.</p>;
  }
  if (state === "CANCELLED") {
    return <p className="mt-6 rounded bg-zinc-100 p-3 text-sm text-zinc-800">Cancelled. Your locked funds were returned to your vault balance.</p>;
  }
  if (state === "RECONCILING" || providerStatus === "UNKNOWN") {
    return <p className="mt-6 rounded bg-amber-50 p-3 text-sm text-amber-900">Outcome not yet confirmed. Funds stay locked until the provider gives a verified answer; nothing is retried blindly.</p>;
  }
  return <p className="mt-6 rounded bg-zinc-50 p-3 text-sm text-zinc-700">In progress: {state}.</p>;
}
