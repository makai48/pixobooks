export type PaymentAllocation = {
  id: string;
  amount: number;
  available: number;
};

export type SettlementMode = "credit" | "channels" | "mixed";

export type SettlementCheck = {
  ok: boolean;
  error?: string;
  allocatedTotal: number;
  creditAmount: number;
};

/**
 * Validate supplier-receipt allocations without mutating what the user typed.
 *
 * A field must never clamp itself while typing: that makes a cashier's amount
 * appear to clear and leaves the final equality error unexplained. We preserve
 * the input and report the exact constraint instead.
 */
export function validateSettlement(
  mode: SettlementMode,
  receiptValue: number,
  allocations: readonly PaymentAllocation[],
): SettlementCheck {
  const total =
    mode === "credit"
      ? 0
      : allocations.reduce(
          (sum, allocation) => sum + Math.max(0, Number(allocation.amount) || 0),
          0,
        );
  const creditAmount = Math.max(0, receiptValue - total);

  if (receiptValue <= 0) {
    return { ok: false, error: "The received quantity has no payable value.", allocatedTotal: total, creditAmount };
  }
  const overAvailable = mode === "credit" ? undefined : allocations.find(
    (allocation) => allocation.amount > allocation.available + 0.01,
  );
  if (overAvailable) {
    return {
      ok: false,
      error: `${overAvailable.id} allocation exceeds its available balance.`,
      allocatedTotal: total,
      creditAmount,
    };
  }
  if (mode === "channels" && Math.abs(total - receiptValue) > 0.01) {
    return {
      ok: false,
      error: `Channel payments are ${Math.abs(total - receiptValue) > 0 ? "not equal to" : "not"} the receipt value.`,
      allocatedTotal: total,
      creditAmount,
    };
  }
  if (mode === "mixed" && total > receiptValue + 0.01) {
    return {
      ok: false,
      error: "Payment allocations cannot exceed the receipt value.",
      allocatedTotal: total,
      creditAmount,
    };
  }
  return { ok: true, allocatedTotal: total, creditAmount };
}
