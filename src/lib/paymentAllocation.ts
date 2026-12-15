export type PaymentAllocation = {
  id: string;
  label?: string;
  amount: number;
  /** Null when the user is not cleared to see this channel's balance. */
  available: number | null;
};

export type SettlementCheck = {
  ok: boolean;
  error?: string;
  allocatedTotal: number;
  creditAmount: number;
};

function money(value: number): string {
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/**
 * Validate supplier-receipt allocations without mutating what the user typed.
 *
 * A field must never clamp itself while typing: that makes a cashier's amount
 * appear to clear and leaves the final equality error unexplained. We preserve
 * the input and report the exact constraint instead.
 *
 * Settlement is derived from the allocations themselves:
 * - allocations equal to the receipt value settle in full;
 * - allocations below it settle partly now and leave the remainder as supplier
 *   credit;
 * - no positive allocation is never acceptable.
 *
 * When a balance is hidden (available === null, the user is not cleared to see
 * it), the client cannot judge sufficiency and must not block: the settlement
 * RPC locks the channel row and judges the real balance inside the transaction.
 */
export function validateSettlement(
  receiptValue: number,
  allocations: readonly PaymentAllocation[],
): SettlementCheck {
  const total = allocations.reduce(
    (sum, allocation) => sum + Math.max(0, Number(allocation.amount) || 0),
    0,
  );
  const creditAmount = Math.max(0, receiptValue - total);

  if (receiptValue <= 0) {
    return {
      ok: false,
      error: "The received quantity has no payable value.",
      allocatedTotal: total,
      creditAmount,
    };
  }
  if (total <= 0) {
    return {
      ok: false,
      error:
        "Select at least one payment channel and enter its amount before receiving.",
      allocatedTotal: total,
      creditAmount,
    };
  }
  const overAvailable = allocations.find(
    (allocation) =>
      allocation.available != null &&
      allocation.amount > allocation.available + 0.01,
  );
  if (overAvailable) {
    return {
      ok: false,
      error: `${overAvailable.label ?? overAvailable.id} allocation exceeds its available balance (entered ${money(overAvailable.amount)}, available ${money(Math.max(0, overAvailable.available ?? 0))}). Split the remainder across another channel or reduce this allocation.`,
      allocatedTotal: total,
      creditAmount,
    };
  }
  if (total > receiptValue + 0.01) {
    return {
      ok: false,
      error: "Payment allocations cannot exceed the receipt value.",
      allocatedTotal: total,
      creditAmount,
    };
  }
  return { ok: true, allocatedTotal: total, creditAmount };
}

/**
 * Distribute an amount across channels in the given order, capped by each
 * channel's available balance. Returns the per-channel amounts to apply and
 * any amount that still cannot be allocated.
 */
export function allocateAcrossChannels(
  amount: number,
  allocations: readonly PaymentAllocation[],
): { allocations: Record<string, number>; unallocated: number } {
  let remaining = Math.max(0, Number(amount) || 0);
  const result: Record<string, number> = {};
  for (const allocation of allocations) {
    // A hidden balance cannot be used for splitting: the caller must not learn
    // it from the resulting amounts.
    const available = Math.max(0, Number(allocation.available ?? 0) || 0);
    const applied = Math.min(remaining, available);
    result[allocation.id] = applied;
    remaining -= applied;
    if (remaining <= 0.005) {
      remaining = 0;
      break;
    }
  }
  return { allocations: result, unallocated: remaining };
}
