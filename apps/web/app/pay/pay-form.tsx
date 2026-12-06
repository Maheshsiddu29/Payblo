"use client";

import { useActionState } from "react";
import { INR_DECIMALS, USDC_DECIMALS, fromBaseUnits } from "../lib/money";
import { type PayState, createIntentAction } from "./actions";
import { LockButton } from "./lock-button";

const INITIAL: PayState = { status: "idle" };

/**
 * The intent form, then the exact authorization the customer is asked to
 * lock.
 *
 * The submit button is disabled while a submission is in flight, and the
 * idempotency key is fixed for this render, so neither a double click nor a
 * resubmission can create two intents.
 *
 * Inputs:
 *   idempotencyKey - One per page render.
 *   vaultAddress - Deployed SettlementVault, or "" when none is deployed.
 *   chainId - Chain the vault is on (296 for Hedera testnet).
 *
 * Returns:
 *   The form, or the review panel once an intent exists.
 *
 * Errors: None. Failures are shown inline.
 */
export function PayForm({
  idempotencyKey,
  vaultAddress,
  chainId,
}: {
  idempotencyKey: string;
  vaultAddress: string;
  chainId: number;
}) {
  const [state, formAction, pending] = useActionState(createIntentAction, INITIAL);

  if (state.status === "created") {
    const intent = state.intent;
    return (
      <section className="mt-8 rounded-lg border border-zinc-200 p-6">
        <h2 className="text-lg font-semibold">Review the authorization</h2>
        <p className="mt-1 text-sm text-zinc-600">
          These are the exact limits the vault will enforce. A settler can only be paid inside them.
        </p>
        <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
          <dt className="text-zinc-500">Most you can be debited</dt>
          <dd className="font-medium">{fromBaseUnits(intent.maxDebitUsdc, USDC_DECIMALS)} USDC</dd>
          <dt className="text-zinc-500">Most of that paid as fee</dt>
          <dd className="font-medium">{fromBaseUnits(intent.maxFeeUsdc, USDC_DECIMALS)} USDC</dd>
          <dt className="text-zinc-500">Least the recipient receives</dt>
          <dd className="font-medium">₹{fromBaseUnits(intent.minInrPaise, INR_DECIMALS)}</dd>
          <dt className="text-zinc-500">Risk preference</dt>
          <dd className="font-medium">{intent.riskPreference}</dd>
          <dt className="text-zinc-500">Expires</dt>
          <dd className="font-medium">
            {new Date(Number(intent.deadlineSeconds) * 1000).toLocaleString()}
          </dd>
          <dt className="text-zinc-500">Recipient</dt>
          <dd className="break-all font-mono text-xs">
            commitment {intent.recipientCommitment} (the UPI id is never put on chain)
          </dd>
          <dt className="text-zinc-500">Must be locked by</dt>
          <dd className="break-all font-mono text-xs">{intent.ownerAddress}</dd>
        </dl>
        {intent.replayed ? (
          <p className="mt-4 text-sm text-zinc-600">
            This is the same intent as your earlier submission; nothing new was authorized.
          </p>
        ) : null}
        <p className="mt-4 rounded bg-zinc-50 p-3 text-sm text-zinc-600">
          Settler quotes come from the agent auction, which is not connected to this page yet. Once
          locked, the order page shows the assigned settler and every step after it.
        </p>
        <LockButton intent={intent} vaultAddress={vaultAddress} chainId={chainId} />
      </section>
    );
  }

  return (
    <form action={formAction} className="mt-8 space-y-5">
      <input type="hidden" name="idempotencyKey" value={idempotencyKey} />
      <Field label="Recipient UPI id" name="recipient" placeholder="name@bank" autoComplete="off" />
      <div className="grid grid-cols-2 gap-4">
        <Field label="Budget (USDC)" name="budgetUsdc" placeholder="10.00" inputMode="decimal" />
        <Field label="Fee cap (USDC)" name="feeCapUsdc" placeholder="0.50" inputMode="decimal" />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <Field label="Minimum INR received" name="minInr" placeholder="800.00" inputMode="decimal" />
        <Field label="Deadline (minutes)" name="deadlineMinutes" placeholder="60" inputMode="numeric" />
      </div>
      <label className="block text-sm">
        <span className="font-medium">Risk preference</span>
        <select
          name="riskPreference"
          defaultValue="BALANCED"
          className="mt-1 block w-full rounded border border-zinc-300 px-3 py-2"
        >
          <option value="CONSERVATIVE">Conservative: proven settlers, more margin</option>
          <option value="BALANCED">Balanced</option>
          <option value="AGGRESSIVE">Aggressive: best price</option>
        </select>
      </label>
      {state.status === "error" ? (
        <p role="alert" className="rounded bg-red-50 p-3 text-sm text-red-800">
          {state.message}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="rounded bg-zinc-950 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {pending ? "Creating…" : "Review authorization"}
      </button>
    </form>
  );
}

/**
 * One labeled text input.
 *
 * Inputs:
 *   label - Visible label.
 *   name - Form field name.
 *   placeholder - Example value.
 *   inputMode - Mobile keyboard hint.
 *   autoComplete - Browser autofill hint.
 *
 * Returns:
 *   The labeled input.
 *
 * Errors: None.
 */
function Field({
  label,
  name,
  placeholder,
  inputMode,
  autoComplete,
}: {
  label: string;
  name: string;
  placeholder: string;
  inputMode?: "decimal" | "numeric";
  autoComplete?: string;
}) {
  return (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <input
        name={name}
        required
        placeholder={placeholder}
        inputMode={inputMode}
        autoComplete={autoComplete}
        className="mt-1 block w-full rounded border border-zinc-300 px-3 py-2"
      />
    </label>
  );
}
