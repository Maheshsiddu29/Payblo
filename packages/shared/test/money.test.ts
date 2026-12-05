import assert from "node:assert/strict";
import { test } from "node:test";
import {
  UINT256_MAX,
  amountFromDecimalString,
  amountToDecimalString,
  assertPayoutAuthorized,
  copyBooks,
  depositCustomer,
  depositSettlerBond,
  feeFromBps,
  holdForUnsettledProvider,
  lockAuthorization,
  notePaymentExposure,
  ProtocolCode,
  ProtocolError,
  quoteFromJson,
  quoteToJson,
  releaseCancelledOrder,
  reserveBond,
  settleSuccess,
  totalDebitUsdc,
  withdrawUnreservedBond,
  zeroBooks,
  type Books,
  type PayoutLimits,
  type Quote,
} from "../src/index.ts";

const PRINCIPAL = 1_000_000n;
const FEE = 25_000n;
const MAX_DEBIT = 1_100_000n;
const MIN_INR = 8_000_000n;
const INR = 8_350_000n;
const BOND = PRINCIPAL;

/**
 * Asserts that a call throws ProtocolError with the expected code.
 *
 * Inputs:
 *   run - Call expected to throw.
 *   code - Rejection code.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the call does not throw that code.
 */
function expectCode(run: () => void, code: ProtocolCode): void {
  assert.throws(run, (error: unknown) => {
    assert.ok(error instanceof ProtocolError);
    assert.equal(error.code, code);
    return true;
  });
}

/**
 * Builds a customer and settler ledger with one order locked and reserved.
 *
 * Inputs: none.
 *
 * Returns:
 *   Books after deposit, lock, bond deposit, reservation, and exposure.
 *
 * Errors: None. The amounts above fit the deposits.
 */
function openBooks(): Books {
  let books = depositCustomer(zeroBooks(), 5_000_000n);
  books = lockAuthorization(books, MAX_DEBIT);
  books = depositSettlerBond(books, 2_000_000n);
  books = reserveBond(books, BOND);
  return notePaymentExposure(books, PRINCIPAL);
}

/**
 * Builds the payout limits used by the settlement tests.
 *
 * Inputs: none.
 *
 * Returns:
 *   Principal, fee, INR, and ceilings in native units or paise.
 *
 * Errors: None.
 */
function limits(): PayoutLimits {
  return {
    principalUsdc: PRINCIPAL,
    feeUsdc: FEE,
    amountInrPaise: INR,
    maxDebitUsdc: MAX_DEBIT,
    maxFeeUsdc: 50_000n,
    minInrPaise: MIN_INR,
  };
}

/**
 * Confirms canonical decimal strings round-trip and reject bad encodings.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a valid amount changes or an invalid string is accepted.
 */
function decimalStringsRejectInvalidAmounts(): void {
  assert.equal(amountToDecimalString(0n), "0");
  assert.equal(amountFromDecimalString(amountToDecimalString(UINT256_MAX)), UINT256_MAX);
  for (const value of ["-1", "1.5", "01", "1e2", "", "+1", "0x10", "1 "]) {
    expectCode(() => amountFromDecimalString(value), ProtocolCode.AMOUNT_FORMAT);
  }
  expectCode(() => amountToDecimalString(-1n), ProtocolCode.AMOUNT_NEGATIVE);
  expectCode(() => amountToDecimalString(UINT256_MAX + 1n), ProtocolCode.AMOUNT_OVERFLOW);
  expectCode(
    () => amountFromDecimalString((UINT256_MAX + 1n).toString(10)),
    ProtocolCode.AMOUNT_OVERFLOW,
  );
}

/**
 * Confirms a quote's JSON amounts are decimal strings and reject a fraction.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If the round-trip changes a field or a fraction is accepted.
 */
function quoteJsonUsesDecimalStrings(): void {
  const quote: Quote = {
    orderId: `0x${"11".repeat(32)}`,
    attempt: 1n,
    settler: `0x${"22".repeat(20)}`,
    recipientCommitment: `0x${"33".repeat(32)}`,
    settlementAsset: `0x${"44".repeat(20)}`,
    principalUsdc: PRINCIPAL,
    feeUsdc: FEE,
    amountInrPaise: INR,
    expiry: 1_893_456_000n,
    nonce: 7n,
  };
  const json = quoteToJson(quote);
  assert.equal(json.principalUsdc, "1000000");
  assert.equal(json.amountInrPaise, "8350000");
  assert.deepEqual(quoteFromJson(json), quote);
  expectCode(
    () => quoteFromJson({ ...json, feeUsdc: "25.0" }),
    ProtocolCode.AMOUNT_FORMAT,
  );
}

/**
 * Confirms principal plus fee, basis-point rounding, and budget limits.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If an in-budget payout is rejected or an over-budget payout is accepted.
 */
function budgetAndMinimumAreEnforced(): void {
  assert.equal(totalDebitUsdc(PRINCIPAL, FEE), PRINCIPAL + FEE);
  assert.equal(feeFromBps(100n, 1n), 0n);
  assert.equal(feeFromBps(PRINCIPAL, 10_000n), PRINCIPAL);
  expectCode(() => feeFromBps(PRINCIPAL, 10_001n), ProtocolCode.AMOUNT_OVERFLOW);
  expectCode(() => totalDebitUsdc(UINT256_MAX, 1n), ProtocolCode.AMOUNT_OVERFLOW);
  assert.equal(assertPayoutAuthorized(limits()), PRINCIPAL + FEE);
  expectCode(
    () => assertPayoutAuthorized({ ...limits(), feeUsdc: 50_001n, maxDebitUsdc: 2_000_000n }),
    ProtocolCode.FEE_EXCEEDED,
  );
  expectCode(
    () => assertPayoutAuthorized({ ...limits(), principalUsdc: 1_080_000n }),
    ProtocolCode.BUDGET_EXCEEDED,
  );
  expectCode(
    () => assertPayoutAuthorized({ ...limits(), amountInrPaise: MIN_INR - 1n }),
    ProtocolCode.BELOW_MINIMUM,
  );
  expectCode(
    () => assertPayoutAuthorized({ ...limits(), principalUsdc: 0n }),
    ProtocolCode.BUDGET_EXCEEDED,
  );
}

/**
 * Confirms success credits only the fee, and failure paths do not.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If principal is added to earned fees or a refund is missing.
 */
function principalIsNotRevenue(): void {
  const before = openBooks();
  const settled = settleSuccess(before, limits(), BOND);
  assert.equal(settled.reimbursementUsdc, PRINCIPAL);
  assert.equal(settled.books.settler.earnedFeesUsdc, FEE);
  assert.equal(settled.books.customer.lockedUsdc, 0n);
  assert.equal(settled.books.customer.availableUsdc, 5_000_000n - MAX_DEBIT + (MAX_DEBIT - PRINCIPAL - FEE));
  assert.equal(settled.books.settler.outstandingExposure, 0n);
  assert.equal(settled.books.settler.reservedBond, 0n);
  const unlocked = releaseCancelledOrder(openBooks(), MAX_DEBIT, BOND, PRINCIPAL);
  assert.equal(unlocked.customer.availableUsdc, 5_000_000n);
  assert.equal(unlocked.customer.lockedUsdc, 0n);
  assert.equal(unlocked.settler.earnedFeesUsdc, 0n);
}

/**
 * Confirms pending and unknown provider status does not move locked funds or exposure.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If a balance changes.
 */
function unsettledProviderKeepsLocks(): void {
  const before = openBooks();
  assert.deepEqual(holdForUnsettledProvider(before, "UNKNOWN"), copyBooks(before));
  assert.deepEqual(holdForUnsettledProvider(before, "PENDING"), copyBooks(before));
  assert.equal(before.customer.lockedUsdc, MAX_DEBIT);
  assert.equal(before.settler.outstandingExposure, PRINCIPAL);
  assert.equal(before.settler.reservedBond, BOND);
}

/**
 * Confirms reserved bond cannot be withdrawn and available bond is the remainder.
 *
 * Inputs: none.
 *
 * Returns: nothing.
 *
 * Errors:
 *   AssertionError - If reserved bond can be withdrawn or the remainder is wrong.
 */
function bondReservationIsSeparateFromCustomerFunds(): void {
  const books = openBooks();
  assert.equal(books.settler.availableBond, 2_000_000n - BOND);
  assert.equal(books.customer.lockedUsdc, MAX_DEBIT);
  expectCode(() => withdrawUnreservedBond(books, 2_000_000n - BOND + 1n), ProtocolCode.BOND_EXCEEDED);
  const withdrawn = withdrawUnreservedBond(books, 100n);
  assert.equal(withdrawn.settler.totalBond, 2_000_000n - 100n);
  assert.equal(withdrawn.settler.reservedBond, BOND);
  assert.equal(withdrawn.settler.availableBond, withdrawn.settler.totalBond - BOND);
  assert.equal(withdrawn.customer.availableUsdc, books.customer.availableUsdc);
}

test("decimal strings reject negative, fractional, and overflowing amounts", decimalStringsRejectInvalidAmounts);
test("quote JSON uses canonical decimal strings", quoteJsonUsesDecimalStrings);
test("fee and debit stay inside the customer budget and INR minimum", budgetAndMinimumAreEnforced);
test("principal is reimbursement and only the fee is earned", principalIsNotRevenue);
test("unknown provider status keeps locked funds and reserved exposure", unsettledProviderKeepsLocks);
test("reserved bond stays separate from customer deposits", bondReservationIsSeparateFromCustomerFunds);
