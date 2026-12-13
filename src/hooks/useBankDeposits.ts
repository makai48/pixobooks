import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapBankDeposit, mapBankingReconciliation } from "@/lib/mappers";
import type { BankDeposit, BankingReconciliation } from "@/types";
import { logAudit } from "@/lib/audit";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness } from "@/lib/tenant";

export function useBankDeposits(fromDate?: string, toDate?: string) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["bank_deposits", businessId, fromDate, toDate],
    queryFn: async () => {
      let q = supabase
        .from("bank_deposits")
        .select("*")
        .order("deposited_at", { ascending: false });
      if (businessId) q = q.eq("business_id", businessId);
      if (fromDate) q = q.gte("deposited_at", fromDate);
      if (toDate) q = q.lte("deposited_at", toDate);
      const { data, error } = await q.limit(500);
      if (error) throw error;
      return (data || []).map(mapBankDeposit);
    },
    refetchInterval: POLL.off,
  });
}

export type BankDepositInput = Partial<BankDeposit> & {
  actor?: { id: string; name: string; role?: string };
};

export function useCreateBankDeposit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: BankDepositInput) => {
      // Banking is strictly a Till → Bank transfer:
      //   • Cashbook (till) is CREDITED by `amount`   (cash out)
      //   • Bank Statement is DEBITED by `amount`     (cash in)
      // It is NOT a sale, income, or expense. A single bank_deposit row
      // is the sole ledger entry — the Cashbook and Bank Statement views
      // in FinancialStatements derive both movements from this one row,
      // guaranteeing they can never diverge and are never double-counted.
      const payload = {
        amount: Number(p.amount || 0),
        from_source: p.fromSource || "cash",
        bank_name: p.bankName || null,
        reference: p.reference || null,
        notes: p.notes || null,
        // Default the business date to `deposited_at` if provided,
        // otherwise business-local today (not UTC).
        deposited_at:
          p.depositedAt ||
          (() => {
            const d = new Date();
            const y = d.getFullYear();
            const m = String(d.getMonth() + 1).padStart(2, "0");
            const day = String(d.getDate()).padStart(2, "0");
            return `${y}-${m}-${day}`;
          })(),
        created_by: p.actor?.id || null,
        created_by_name: p.actor?.name || null,
      };
      const { data, error } = await supabase
        .from("bank_deposits")
        .insert(withBusiness(payload))
        .select()
        .single();
      if (error) throw error;
      if (p.actor) {
        await logAudit(p.actor, "bank.deposit", "bank_deposit", data.id, {
          amount: payload.amount,
          bank: payload.bank_name,
        });
      }
      return mapBankDeposit(data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["bank_deposits"] });
      // A new deposit changes the till → so the live b/f for every
      // day AFTER this deposit's date must be re-derived.
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
      // The most-recently-used bank/account may have changed too.
      qc.invalidateQueries({ queryKey: ["mru_bank_account"] });
    },
  });
}

/**
 * Append-only banking reconciliations for the active business.
 *
 * Banking entries themselves are immutable (the database rejects every
 * update/delete); a correction lives here as its own row plus the
 * compensating reversal/corrected deposit rows the RPC posted.
 */
const RECONCILIATION_COLUMNS =
  "id, business_id, original_deposit_id, previous_reconciliation_id, reversal_deposit_id, corrected_deposit_id, posting_date, corrected_deposited_at, before_amount, corrected_amount, amount_delta, before_bank_name, corrected_bank_name, before_reference, corrected_reference, before_notes, corrected_notes, before_deposited_at, reason, evidence_reference, operation_id, created_by, created_by_name, created_at";

export function useBankingReconciliations() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["banking_reconciliations", businessId],
    queryFn: async (): Promise<BankingReconciliation[]> => {
      let q = supabase
        .from("banking_reconciliations")
        .select(RECONCILIATION_COLUMNS)
        .order("created_at", { ascending: false });
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q.limit(500);
      if (error) throw error;
      return (data || []).map((r) => mapBankingReconciliation(r as Record<string, unknown>));
    },
    enabled: !!businessId,
    refetchInterval: POLL.off,
  });
}

export type PostBankingReconciliationInput = {
  originalDepositId: string;
  correctedAmount: number;
  correctedDepositedAt: string;
  correctedBankName?: string | null;
  correctedReference?: string | null;
  correctedNotes?: string | null;
  postingDate: string;
  reason: string;
  evidenceReference?: string | null;
  operationId: string;
  actor?: { id: string; name: string; role?: string };
};

export type PostBankingReconciliationResult = {
  duplicate: boolean;
  reconciliationId: string | null;
  originalDepositId: string | null;
  reversalDepositId: string | null;
  correctedDepositId: string | null;
  amountDelta: number | null;
};

/**
 * Post a reconciliation correction. The RPC is the only writer: it checks
 * the dedicated `finance.bank.reconcile` permission (or owner/admin tier),
 * locks the original entry, and atomically inserts the reversal deposit,
 * the corrected deposit and the reconciliation audit row. A retry with
 * the same operation id returns the existing posting instead of doubling.
 */
export function usePostBankingReconciliation() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: PostBankingReconciliationInput): Promise<PostBankingReconciliationResult> => {
      const { data, error } = await supabase.rpc("post_banking_reconciliation", {
        p_original_deposit_id: p.originalDepositId,
        p_corrected_amount: p.correctedAmount,
        p_corrected_deposited_at: p.correctedDepositedAt,
        p_corrected_bank_name: p.correctedBankName ?? null,
        p_corrected_reference: p.correctedReference ?? null,
        p_corrected_notes: p.correctedNotes ?? null,
        p_posting_date: p.postingDate,
        p_reason: p.reason,
        p_evidence_reference: p.evidenceReference ?? null,
        p_operation_id: p.operationId,
      });
      if (error) throw error;
      const result = (data ?? {}) as Record<string, unknown>;
      const parsed: PostBankingReconciliationResult = {
        duplicate: result.duplicate === true,
        reconciliationId: (result.reconciliation_id as string) ?? null,
        originalDepositId: (result.original_deposit_id as string) ?? null,
        reversalDepositId: (result.reversal_deposit_id as string) ?? null,
        correctedDepositId: (result.corrected_deposit_id as string) ?? null,
        amountDelta:
          result.amount_delta != null ? Number(result.amount_delta) : null,
      };
      if (p.actor) {
        await logAudit(p.actor, "bank.reconciliation", "banking_reconciliation", parsed.reconciliationId, {
          originalDepositId: p.originalDepositId,
          correctedAmount: p.correctedAmount,
          amountDelta: parsed.amountDelta,
          postingDate: p.postingDate,
          duplicate: parsed.duplicate,
        });
      }
      return parsed;
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["bank_deposits"] });
      qc.invalidateQueries({ queryKey: ["banking_reconciliations"] });
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
      qc.invalidateQueries({ queryKey: ["mru_bank_account"] });
    },
  });
}
/**
 * Most-recently-used Bank/Account name — used to auto-select the
 * Bank/Account dropdown in the Daily Balancing modal. Falls back to
 * `null` when the shop has never banked before, in which case the
 * form starts empty. Automatically re-fetches when a new deposit is
 * created or reconciled (see invalidations above).
 *
 * Note: this returns the last NON-EMPTY bank_name, so the auto-select
 * never suggests a placeholder value.
 */
export function useMostRecentBankAccount() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["mru_bank_account", businessId],
    queryFn: async () => {
      let q = supabase
        .from("bank_deposits")
        .select("bank_name")
        .not("bank_name", "is", null)
        .neq("bank_name", "")
        .order("created_at", { ascending: false })
        .limit(1);
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q.maybeSingle();
      if (error) return null;
      const name = data?.bank_name || null;
      return name && name.trim() ? name.trim() : null;
    },
    staleTime: 30000,
  });
}

