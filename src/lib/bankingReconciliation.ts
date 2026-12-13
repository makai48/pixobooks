import type { BankDeposit, BankingReconciliation } from "@/types";

/**
 * Effective banking values after reconciliations.
 *
 * A banking entry itself is immutable. Its current truth is the original
 * row plus the latest posted reconciliation for it: each reconciliation
 * stores the corrected amount/date/bank/reference/notes, so the effective
 * values are simply the newest correction (or the original when there is
 * none yet).
 */
export type EffectiveBankingValues = {
  amount: number;
  depositedAt: string;
  bankName: string | null;
  reference: string | null;
  notes: string | null;
};

export type CorrectedBankingValues = {
  amount: number;
  depositedAt: string;
  bankName?: string | null;
  reference?: string | null;
  notes?: string | null;
};

function clean(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed ? trimmed : null;
}

/** Newest posted reconciliation for one original entry, or null. */
export function latestReconciliationFor(
  reconciliations: BankingReconciliation[],
  originalDepositId: string,
): BankingReconciliation | null {
  let latest: BankingReconciliation | null = null;
  for (const reconciliation of reconciliations) {
    if (reconciliation.originalDepositId !== originalDepositId) continue;
    if (!latest || reconciliation.createdAt >= latest.createdAt) {
      latest = reconciliation;
    }
  }
  return latest;
}

/** What the entry effectively says today, after any reconciliations. */
export function effectiveBankingValues(
  original: BankDeposit,
  reconciliations: BankingReconciliation[],
): EffectiveBankingValues {
  const latest = latestReconciliationFor(reconciliations, original.id);
  if (!latest) {
    return {
      amount: original.amount,
      depositedAt: original.depositedAt,
      bankName: original.bankName ?? null,
      reference: original.reference ?? null,
      notes: original.notes ?? null,
    };
  }
  return {
    amount: latest.correctedAmount,
    depositedAt: latest.correctedDepositedAt,
    bankName: latest.correctedBankName ?? null,
    reference: latest.correctedReference ?? null,
    notes: latest.correctedNotes ?? null,
  };
}

/** True when the proposed correction actually changes anything. */
export function bankingValuesChanged(
  before: EffectiveBankingValues,
  after: CorrectedBankingValues,
): boolean {
  return (
    before.amount !== after.amount ||
    before.depositedAt !== after.depositedAt ||
    clean(before.bankName) !== clean(after.bankName) ||
    clean(before.reference) !== clean(after.reference) ||
    clean(before.notes) !== clean(after.notes)
  );
}

/**
 * True for the compensating rows a reconciliation posts (the reversal and
 * the corrected entry). Those rows are part of the audit trail, never
 * themselves reconciliation targets — corrections always address the
 * original entry again.
 */
export function isReconciliationEntry(deposit: Pick<BankDeposit, "fromSource">): boolean {
  return (deposit.fromSource || "").startsWith("reconciliation");
}
