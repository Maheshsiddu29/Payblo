import { ProtocolCode, ProtocolError } from "./errors.ts";

/** Largest unsigned 256-bit integer. Token amounts must fit in this range. */
export const UINT256_MAX = (1n << 256n) - 1n;

/** Denominator for a basis-point rate. 10_000 bps is 100 percent. */
export const BPS_DENOMINATOR = 10_000n;

export type CustomerBalance = {
  availableUsdc: bigint;
  lockedUsdc: bigint;
};

export type SettlerAccounting = {
  totalBond: bigint;
  reservedBond: bigint;
  availableBond: bigint;
  outstandingExposure: bigint;
  earnedFeesUsdc: bigint;
};

export type Books = {
  customer: CustomerBalance;
  settler: SettlerAccounting;
};

/**
 * Rejects a token amount that is negative or larger than uint256.
 *
 * Inputs:
 *   amount - Integer token amount in native units, or paise when the caller says so.
 *   label - Field name used in the error message.
 *
 * Returns: nothing.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amount is below zero.
 *   ProtocolError AMOUNT_OVERFLOW - If amount is above uint256.
 */
export function assertUint256(amount: bigint, label: string): void {
  if (amount < 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, `${label} must not be negative`);
  }
  if (amount > UINT256_MAX) {
    throw new ProtocolError(ProtocolCode.AMOUNT_OVERFLOW, `${label} exceeds uint256`);
  }
}

/**
 * Adds two uint256 amounts and rejects overflow.
 *
 * Inputs:
 *   left - First amount in native token units or paise.
 *   right - Second amount in the same unit.
 *   label - Name of the sum, used in the error.
 *
 * Returns:
 *   The sum, in the same unit.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If either input is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If either input or the sum exceeds uint256.
 */
export function addAmounts(left: bigint, right: bigint, label: string): bigint {
  assertUint256(left, label);
  assertUint256(right, label);
  const sum = left + right;
  if (sum > UINT256_MAX) {
    throw new ProtocolError(ProtocolCode.AMOUNT_OVERFLOW, `${label} exceeds uint256`);
  }
  return sum;
}

/**
 * Serializes a uint256 amount as a base-10 string for JSON.
 *
 * Inputs:
 *   amount - Token amount or paise. Zero is allowed.
 *
 * Returns:
 *   A decimal string with no sign, fraction, or leading zeros.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amount is below zero.
 *   ProtocolError AMOUNT_OVERFLOW - If amount exceeds uint256.
 */
export function amountToDecimalString(amount: bigint): string {
  assertUint256(amount, "amount");
  return amount.toString(10);
}

/**
 * Parses a JSON decimal string into a uint256 amount.
 *
 * Inputs:
 *   value - A base-10 integer string. Leading zeros, signs, and fractions are rejected.
 *
 * Returns:
 *   The amount as a bigint in the caller's unit.
 *
 * Errors:
 *   ProtocolError AMOUNT_FORMAT - If the string is not a canonical decimal integer.
 *   ProtocolError AMOUNT_OVERFLOW - If the value exceeds uint256.
 */
export function amountFromDecimalString(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new ProtocolError(
      ProtocolCode.AMOUNT_FORMAT,
      "Amount must be a decimal string with no sign, fraction, or leading zeros",
    );
  }
  const amount = BigInt(value);
  assertUint256(amount, "amount");
  return amount;
}

/**
 * Calculates principal plus fee for one payout.
 *
 * Inputs:
 *   principalUsdc - Settlement-asset units owed as reimbursement, not as revenue.
 *   feeUsdc - Service fee in the same native token units.
 *
 * Returns:
 *   totalDebitUsdc - The customer debit, in native token units.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If either amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If the sum exceeds uint256.
 */
export function totalDebitUsdc(principalUsdc: bigint, feeUsdc: bigint): bigint {
  return addAmounts(principalUsdc, feeUsdc, "totalDebitUsdc");
}

/**
 * Calculates a fee in basis points, rounded down.
 *
 * Inputs:
 *   amount - Base amount in native token units.
 *   feeBps - Fee rate in basis points. 10_000 is 100 percent.
 *
 * Returns:
 *   The fee in the same unit as amount. Remainder below one unit is dropped.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If amount or feeBps is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If amount exceeds uint256 or feeBps is above 10_000.
 */
export function feeFromBps(amount: bigint, feeBps: bigint): bigint {
  assertUint256(amount, "amount");
  if (feeBps < 0n || feeBps > BPS_DENOMINATOR) {
    throw new ProtocolError(ProtocolCode.AMOUNT_OVERFLOW, "feeBps must be from 0 to 10000");
  }
  return (amount * feeBps) / BPS_DENOMINATOR;
}

export type PayoutLimits = {
  principalUsdc: bigint;
  feeUsdc: bigint;
  amountInrPaise: bigint;
  maxDebitUsdc: bigint;
  maxFeeUsdc: bigint;
  minInrPaise: bigint;
};

/**
 * Checks a payout against the customer's authorized budget and minimum INR.
 *
 * Inputs:
 *   limits - Principal, fee, INR amount, and the intent ceilings. USDC fields are
 *   native token units. INR fields are paise.
 *
 * Returns:
 *   totalDebitUsdc - principalUsdc + feeUsdc, in native token units.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If any amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If a sum exceeds uint256.
 *   ProtocolError BUDGET_EXCEEDED - If principal is zero or principal plus fee
 *   is above maxDebitUsdc.
 *   ProtocolError FEE_EXCEEDED - If the fee is above maxFeeUsdc.
 *   ProtocolError BELOW_MINIMUM - If INR paise are zero or below minInrPaise.
 */
export function assertPayoutAuthorized(limits: PayoutLimits): bigint {
  assertUint256(limits.maxDebitUsdc, "maxDebitUsdc");
  assertUint256(limits.maxFeeUsdc, "maxFeeUsdc");
  assertUint256(limits.minInrPaise, "minInrPaise");
  if (limits.principalUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.BUDGET_EXCEEDED, "Principal must be positive");
  }
  if (limits.feeUsdc > limits.maxFeeUsdc) {
    throw new ProtocolError(ProtocolCode.FEE_EXCEEDED, "Fee is above the authorized maximum");
  }
  const debit = totalDebitUsdc(limits.principalUsdc, limits.feeUsdc);
  if (debit > limits.maxDebitUsdc) {
    throw new ProtocolError(
      ProtocolCode.BUDGET_EXCEEDED,
      "Principal plus fee is above the authorized debit",
    );
  }
  if (limits.amountInrPaise <= 0n || limits.amountInrPaise < limits.minInrPaise) {
    throw new ProtocolError(
      ProtocolCode.BELOW_MINIMUM,
      "INR amount is below the authorized minimum",
    );
  }
  return debit;
}

/**
 * Returns ledgers with every balance at zero.
 *
 * Inputs: none.
 *
 * Returns:
 *   Customer, settler, and refund balances of zero.
 *
 * Errors: None.
 */
export function zeroBooks(): Books {
  return {
    customer: { availableUsdc: 0n, lockedUsdc: 0n },
    settler: {
      totalBond: 0n,
      reservedBond: 0n,
      availableBond: 0n,
      outstandingExposure: 0n,
      earnedFeesUsdc: 0n,
    },
  };
}

/**
 * Copies ledger balances so callers can compare them later.
 *
 * Inputs:
 *   books - Current customer, settler, and refund balances.
 *
 * Returns:
 *   A separate Books value with the same amounts.
 *
 * Errors: None.
 */
export function copyBooks(books: Books): Books {
  return {
    customer: { ...books.customer },
    settler: { ...books.settler },
  };
}

/**
 * Credits a customer deposit to available balance.
 *
 * Inputs:
 *   books - Current ledgers. Settler balances are unchanged.
 *   amountUsdc - Native token units to credit. Must be positive.
 *
 * Returns:
 *   Ledgers whose available balance includes the deposit.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If the deposit is not positive.
 *   ProtocolError AMOUNT_OVERFLOW - If the balance exceeds uint256.
 */
export function depositCustomer(books: Books, amountUsdc: bigint): Books {
  if (amountUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Deposit must be positive");
  }
  const next = copyBooks(books);
  next.customer.availableUsdc = addAmounts(books.customer.availableUsdc, amountUsdc, "availableUsdc");
  return next;
}

/**
 * Locks the customer's authorized maximum for a new order.
 *
 * Inputs:
 *   books - Current ledgers.
 *   maxDebitUsdc - Native token units to move from available to locked.
 *
 * Returns:
 *   Ledgers with the authorization locked. Bonds are unchanged.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If maxDebitUsdc is not positive.
 *   ProtocolError INSUFFICIENT_FUNDS - If available balance is too small.
 *   ProtocolError AMOUNT_OVERFLOW - If the locked balance exceeds uint256.
 */
export function lockAuthorization(books: Books, maxDebitUsdc: bigint): Books {
  if (maxDebitUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Locked authorization must be positive");
  }
  assertUint256(maxDebitUsdc, "maxDebitUsdc");
  if (books.customer.availableUsdc < maxDebitUsdc) {
    throw new ProtocolError(ProtocolCode.INSUFFICIENT_FUNDS, "Available balance is below the debit");
  }
  const next = copyBooks(books);
  next.customer.availableUsdc = books.customer.availableUsdc - maxDebitUsdc;
  next.customer.lockedUsdc = addAmounts(books.customer.lockedUsdc, maxDebitUsdc, "lockedUsdc");
  return next;
}

/**
 * Credits a settler bond deposit and refreshes available bond.
 *
 * Inputs:
 *   books - Current ledgers. Customer funds are unchanged.
 *   amountUsdc - Native token units of bond to add. Must be positive.
 *
 * Returns:
 *   Ledgers whose total and available bond include the deposit.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If the deposit is not positive.
 *   ProtocolError AMOUNT_OVERFLOW - If the bond exceeds uint256.
 */
export function depositSettlerBond(books: Books, amountUsdc: bigint): Books {
  if (amountUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Bond deposit must be positive");
  }
  const next = copyBooks(books);
  const totalBond = addAmounts(books.settler.totalBond, amountUsdc, "totalBond");
  next.settler.totalBond = totalBond;
  next.settler.availableBond = totalBond - next.settler.reservedBond;
  return next;
}

/**
 * Reserves settler bond for one assigned order.
 *
 * Inputs:
 *   books - Current ledgers.
 *   bondUsdc - Native token units to reserve. The vault reserves the assigned
 *   principal, which is 100 percent of principalUsdc.
 *
 * Returns:
 *   Ledgers with reserved bond increased and available bond decreased.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If bondUsdc is not positive.
 *   ProtocolError BOND_EXCEEDED - If available bond is too small.
 */
export function reserveBond(books: Books, bondUsdc: bigint): Books {
  if (bondUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Reserved bond must be positive");
  }
  assertUint256(bondUsdc, "bondUsdc");
  if (books.settler.availableBond < bondUsdc) {
    throw new ProtocolError(ProtocolCode.BOND_EXCEEDED, "Available bond is below the reservation");
  }
  const next = copyBooks(books);
  next.settler.reservedBond = addAmounts(books.settler.reservedBond, bondUsdc, "reservedBond");
  next.settler.availableBond = next.settler.totalBond - next.settler.reservedBond;
  return next;
}

/**
 * Releases reserved bond back to the settler's available bond.
 *
 * Inputs:
 *   books - Current ledgers.
 *   bondUsdc - Native token units to release. Zero leaves the bond unchanged.
 *
 * Returns:
 *   Ledgers with the reservation reduced.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If bondUsdc is negative.
 *   ProtocolError BOND_EXCEEDED - If the release is larger than the reservation.
 */
export function releaseReservedBond(books: Books, bondUsdc: bigint): Books {
  assertUint256(bondUsdc, "bondUsdc");
  if (bondUsdc > books.settler.reservedBond) {
    throw new ProtocolError(ProtocolCode.BOND_EXCEEDED, "Release is above the reserved bond");
  }
  const next = copyBooks(books);
  next.settler.reservedBond = books.settler.reservedBond - bondUsdc;
  next.settler.availableBond = next.settler.totalBond - next.settler.reservedBond;
  return next;
}

/**
 * Withdraws bond that is not reserved.
 *
 * Inputs:
 *   books - Current ledgers.
 *   amountUsdc - Native token units to remove from total bond.
 *
 * Returns:
 *   Ledgers with total and available bond reduced. Reserved bond is unchanged.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If the withdrawal is not positive.
 *   ProtocolError BOND_EXCEEDED - If available bond cannot cover the withdrawal.
 */
export function withdrawUnreservedBond(books: Books, amountUsdc: bigint): Books {
  if (amountUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Bond withdrawal must be positive");
  }
  assertUint256(amountUsdc, "amountUsdc");
  if (books.settler.availableBond < amountUsdc) {
    throw new ProtocolError(ProtocolCode.BOND_EXCEEDED, "Only unreserved bond can be withdrawn");
  }
  const next = copyBooks(books);
  next.settler.totalBond = books.settler.totalBond - amountUsdc;
  next.settler.availableBond = next.settler.totalBond - next.settler.reservedBond;
  return next;
}

/**
 * Records principal the settler is now exposed to off chain.
 *
 * Inputs:
 *   books - Current ledgers.
 *   principalUsdc - Native token units of principal. This is exposure, not revenue.
 *
 * Returns:
 *   Ledgers with outstanding exposure increased.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If principal is not positive.
 *   ProtocolError AMOUNT_OVERFLOW - If exposure exceeds uint256.
 */
export function notePaymentExposure(books: Books, principalUsdc: bigint): Books {
  if (principalUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Exposure must be positive");
  }
  const next = copyBooks(books);
  next.settler.outstandingExposure = addAmounts(
    books.settler.outstandingExposure,
    principalUsdc,
    "outstandingExposure",
  );
  return next;
}

/**
 * Clears principal exposure after a payout reaches a terminal result.
 *
 * Inputs:
 *   books - Current ledgers.
 *   principalUsdc - Native token units of exposure to remove.
 *
 * Returns:
 *   Ledgers with outstanding exposure reduced. Fees are unchanged.
 *
 * Errors:
 *   ProtocolError AMOUNT_NEGATIVE - If principal is negative.
 *   ProtocolError INSUFFICIENT_FUNDS - If exposure is smaller than principal.
 */
export function clearPaymentExposure(books: Books, principalUsdc: bigint): Books {
  assertUint256(principalUsdc, "principalUsdc");
  if (principalUsdc > books.settler.outstandingExposure) {
    throw new ProtocolError(ProtocolCode.INSUFFICIENT_FUNDS, "Exposure is below the principal");
  }
  const next = copyBooks(books);
  next.settler.outstandingExposure = books.settler.outstandingExposure - principalUsdc;
  return next;
}

export type SettlementRelease = {
  books: Books;
  reimbursementUsdc: bigint;
};

/**
 * Settles a locked authorization after verified payout success.
 *
 * Inputs:
 *   books - Ledgers with the order's maximum still locked, bond still reserved,
 *   and exposure still outstanding.
 *   limits - Authorized payout. USDC fields are native units. INR fields are paise.
 *   bondUsdc - Reserved bond to release, in native units.
 *
 * Returns:
 *   books - Locked funds reduced by maxDebitUsdc. Unused authorization returns
 *   to available. Earned fees increase by the fee only.
 *   reimbursementUsdc - The principal paid to the settler as reimbursement.
 *
 * Errors:
 *   ProtocolError BUDGET_EXCEEDED - If principal is not positive or principal plus
 *   fee is above maxDebitUsdc.
 *   ProtocolError FEE_EXCEEDED - If the fee is above maxFeeUsdc.
 *   ProtocolError BELOW_MINIMUM - If INR paise are below the minimum.
 *   ProtocolError INSUFFICIENT_FUNDS - If the lock or exposure cannot cover the payout.
 *   ProtocolError BOND_EXCEEDED - If reserved bond is smaller than bondUsdc.
 *   ProtocolError AMOUNT_NEGATIVE - If an amount is negative.
 *   ProtocolError AMOUNT_OVERFLOW - If a balance exceeds uint256.
 */
export function settleSuccess(
  books: Books,
  limits: PayoutLimits,
  bondUsdc: bigint,
): SettlementRelease {
  const debit = assertPayoutAuthorized(limits);
  if (books.customer.lockedUsdc < limits.maxDebitUsdc) {
    throw new ProtocolError(ProtocolCode.INSUFFICIENT_FUNDS, "Locked balance is below the authorization");
  }
  let next = clearPaymentExposure(books, limits.principalUsdc);
  next = releaseReservedBond(next, bondUsdc);
  const unused = limits.maxDebitUsdc - debit;
  next.customer.lockedUsdc = books.customer.lockedUsdc - limits.maxDebitUsdc;
  next.customer.availableUsdc = addAmounts(next.customer.availableUsdc, unused, "availableUsdc");
  next.settler.earnedFeesUsdc = addAmounts(
    next.settler.earnedFeesUsdc,
    limits.feeUsdc,
    "earnedFeesUsdc",
  );
  return { books: next, reimbursementUsdc: limits.principalUsdc };
}

/**
 * Keeps locked funds and reserved exposure while a provider result is not terminal.
 *
 * Inputs:
 *   books - Ledgers during PAYING or RECONCILING.
 *   status - PENDING or UNKNOWN. Success and failure are rejected here.
 *
 * Returns:
 *   A copy of the same balances.
 *
 * Errors:
 *   ProtocolError STATUS_UNKNOWN - If status is not PENDING or UNKNOWN.
 */
export function holdForUnsettledProvider(
  books: Books,
  status: "PENDING" | "UNKNOWN",
): Books {
  if (status !== "PENDING" && status !== "UNKNOWN") {
    throw new ProtocolError(
      ProtocolCode.STATUS_UNKNOWN,
      "Only pending or unknown provider status keeps the lock unchanged",
    );
  }
  return copyBooks(books);
}

/**
 * Returns a cancelled authorization to the customer and releases settler risk.
 *
 * Inputs:
 *   books - Current ledgers.
 *   maxDebitUsdc - Locked native units belonging to this order.
 *   bondUsdc - Reserved bond to release. Zero is allowed when nothing was reserved.
 *   principalUsdc - Exposure to clear. Zero is allowed when payment never started.
 *
 * Returns:
 *   Ledgers with the lock returned to available balance. Earned fees are unchanged.
 *
 * Errors:
 *   ProtocolError INSUFFICIENT_FUNDS - If the lock or exposure is too small.
 *   ProtocolError BOND_EXCEEDED - If reserved bond is smaller than bondUsdc.
 *   ProtocolError AMOUNT_NEGATIVE - If an amount is negative.
 */
export function releaseCancelledOrder(
  books: Books,
  maxDebitUsdc: bigint,
  bondUsdc: bigint,
  principalUsdc: bigint,
): Books {
  assertUint256(maxDebitUsdc, "maxDebitUsdc");
  if (maxDebitUsdc <= 0n) {
    throw new ProtocolError(ProtocolCode.AMOUNT_NEGATIVE, "Cancelled lock must be positive");
  }
  if (books.customer.lockedUsdc < maxDebitUsdc) {
    throw new ProtocolError(ProtocolCode.INSUFFICIENT_FUNDS, "Locked balance is below the cancelled order");
  }
  let next = releaseReservedBond(books, bondUsdc);
  next = clearPaymentExposure(next, principalUsdc);
  next.customer.lockedUsdc = books.customer.lockedUsdc - maxDebitUsdc;
  next.customer.availableUsdc = addAmounts(next.customer.availableUsdc, maxDebitUsdc, "availableUsdc");
  return next;
}
