import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapExpense } from "@/lib/mappers";
import { getActiveBranchId, useActiveBranch } from "@/hooks/useBranches";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness } from "@/lib/tenant";
import { explainWriteError, requireWriteSession } from "@/lib/writeSession";
import type { Expense } from "@/types";

/**
 * What a screen actually shows. At least one bound is required so no caller
 * can pull the whole ledger: a dated screen passes its period, a history
 * screen passes the one category it derives from.
 */
export type ExpenseFilter =
  | { from: string; to: string; category?: string }
  | { category: string; from?: string; to?: string };

export function useExpenses(filter: ExpenseFilter) {
  const branch = useActiveBranch();
  const branchId = branch === "all" ? null : branch;
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  // Empty strings are not bounds: normalize them so a caller cannot sneak past
  // the union and pull the ledger.
  const from = filter.from?.trim() || undefined;
  const to = filter.to?.trim() || undefined;
  const category = filter.category?.trim() || undefined;
  return useQuery({
    queryKey: [
      "expenses",
      businessId,
      branchId,
      from ?? null,
      to ?? null,
      category ?? null,
    ],
    queryFn: async () => {
      if (!from && !to && !category) {
        throw new Error("Expense list needs a date range or a category.");
      }
      // Only the requested window is downloaded. Pages stay inside that
      // window (the server caps a response at 1000 rows), so a big period is
      // complete without ever fetching the whole ledger. The filter is part
      // of the key: each period is fetched once and then served from cache
      // while mutations refresh the active range.
      const PAGE = 1000;
      const rows: Record<string, unknown>[] = [];
      for (let start = 0; ; start += PAGE) {
        let q = supabase
          .from("expenses")
          .select("*")
          .order("expense_date", { ascending: false })
          .order("id", { ascending: true })
          .range(start, start + PAGE - 1);
        if (from) q = q.gte("expense_date", from);
        if (to) q = q.lte("expense_date", to);
        // ilike is case-insensitive equality without wildcards: payroll rows
        // imported as "salary" must not disappear from the history.
        if (category) q = q.ilike("category", category);
        if (businessId) q = q.eq("business_id", businessId);
        if (branchId) q = q.eq("branch_id", branchId);
        const { data, error } = await q;
        if (error) throw error;
        rows.push(...(data ?? []));
        if (!data || data.length < PAGE) break;
      }
      return rows.map(mapExpense);
    },
    refetchInterval: POLL.off,
  });
}

export type ExpenseInput = Partial<Expense> & {
  id?: string;
  createdBy?: string | null;
  createdByName?: string;
};

export function useUpsertExpense() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (e: ExpenseInput) => {
      await requireWriteSession();
      try {
        return await writeExpense(e);
      } catch (error) {
        throw explainWriteError(error, { resource: "Expense" });
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}

async function writeExpense(e: ExpenseInput) {
  const payload: Record<string, unknown> = {
    category: e.category || "General",
    description: e.description || "",
    amount: e.amount ?? 0,
    expense_date: e.expenseDate || new Date().toISOString().slice(0, 10),
    payment_method: e.paymentMethod || "cash",
    ...(e.paymentChannelId ? { payment_channel_id: e.paymentChannelId } : {}),
    vendor: e.vendor || null,
    notes: e.notes || null,
    updated_at: new Date().toISOString(),
  };
  if (e.id) {
    const { data, error } = await supabase
      .from("expenses")
      .update(payload)
      .eq("id", e.id)
      .select()
      .single();
    if (error) throw error;
    return mapExpense(data);
  }
  const insertPayload = withBusiness({
    ...payload,
    created_by: e.createdBy || null,
    created_by_name: e.createdByName || null,
    branch_id: getActiveBranchId(),
  });
  const { data, error } = await supabase
    .from("expenses")
    .insert(insertPayload)
    .select()
    .single();
  if (error) throw error;
  return mapExpense(data);
}

export function useDeleteExpense() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (id: string) => {
      await requireWriteSession();
      const { error } = await supabase.from("expenses").delete().eq("id", id);
      if (error) {
        throw explainWriteError(error, { resource: "Expense", action: "deleted" });
      }
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["expenses"] });
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}
