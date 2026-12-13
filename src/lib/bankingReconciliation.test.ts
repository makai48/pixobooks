import { describe, expect, it } from "vitest";
import {
  bankingValuesChanged,
  effectiveBankingValues,
  isReconciliationEntry,
  latestReconciliationFor,
} from "./bankingReconciliation";
import type { BankDeposit, BankingReconciliation } from "@/types";

const original: BankDeposit = {
  id: "dep-1",
  amount: 100000,
  fromSource: "cash",
  bankName: "Stanbic",
  reference: "SLIP-1",
  notes: "morning banking",
  depositedAt: "2026-12-10",
  createdBy: "u1",
  createdByName: "Amina",
  createdAt: "2026-12-10T08:00:00Z",
};

const reconciliation = (
  partial: Partial<BankingReconciliation>,
): BankingReconciliation =>
  ({
    id: "rec-1",
    businessId: "biz",
    originalDepositId: "dep-1",
    previousReconciliationId: null,
    reversalDepositId: "dep-rev",
    correctedDepositId: "dep-corr",
    postingDate: "2026-12-12",
    correctedDepositedAt: "2026-12-10",
    beforeAmount: 100000,
    correctedAmount: 90000,
    amountDelta: -10000,
    beforeBankName: "Stanbic",
    correctedBankName: "Stanbic",
    beforeReference: "SLIP-1",
    correctedReference: "SLIP-1",
    beforeNotes: "morning banking",
    correctedNotes: "morning banking",
    beforeDepositedAt: "2026-12-10",
    reason: "Bank slip total was 90,000; till count keyed 100,000",
    evidenceReference: "SLIP-9",
    operationId: "op-1",
    createdBy: "u2",
    createdByName: "Brian",
    createdAt: "2026-12-12T09:00:00Z",
    ...partial,
  }) as BankingReconciliation;

describe("effectiveBankingValues", () => {
  it("falls back to the original entry when nothing was posted", () => {
    expect(effectiveBankingValues(original, [])).toEqual({
      amount: 100000,
      depositedAt: "2026-12-10",
      bankName: "Stanbic",
      reference: "SLIP-1",
      notes: "morning banking",
    });
  });

  it("reads the newest correction for this entry only", () => {
    const older = reconciliation({ id: "rec-0", createdAt: "2026-12-11T09:00:00Z", correctedAmount: 95000 });
    const other = reconciliation({ id: "rec-x", originalDepositId: "dep-2", createdAt: "2026-12-13T09:00:00Z", correctedAmount: 1 });
    const effective = effectiveBankingValues(original, [older, other, reconciliation({})]);
    expect(effective.amount).toBe(90000);
    expect(latestReconciliationFor([older, other], "dep-1")?.id).toBe("rec-0");
    expect(latestReconciliationFor([older], "dep-2")).toBeNull();
  });
});

describe("bankingValuesChanged", () => {
  const before = effectiveBankingValues(original, [reconciliation({})]);

  it("detects amount, date and metadata changes", () => {
    expect(bankingValuesChanged(before, { ...before, amount: 91000 })).toBe(true);
    expect(bankingValuesChanged(before, { ...before, depositedAt: "2026-12-11" })).toBe(true);
    expect(bankingValuesChanged(before, { ...before, bankName: "Equity" })).toBe(true);
    expect(bankingValuesChanged(before, { ...before, reference: "SLIP-2" })).toBe(true);
    expect(bankingValuesChanged(before, { ...before, notes: "corrected" })).toBe(true);
  });

  it("treats blank and null metadata as the same value", () => {
    expect(
      bankingValuesChanged(
        { ...before, bankName: null, reference: null, notes: null },
        { ...before, bankName: "  ", reference: "", notes: null },
      ),
    ).toBe(false);
    expect(bankingValuesChanged(before, { ...before })).toBe(false);
  });
});

describe("isReconciliationEntry", () => {
  it("flags compensating rows, not originals", () => {
    expect(isReconciliationEntry({ fromSource: "reconciliation" })).toBe(true);
    expect(isReconciliationEntry({ fromSource: "reconciliation_reversal" })).toBe(true);
    expect(isReconciliationEntry({ fromSource: "cash" })).toBe(false);
  });
});
