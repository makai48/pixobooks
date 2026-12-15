import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { mapDailyBalancing, mapDailyBalancingRevision } from "@/lib/mappers";
import type { DailyBalancing, DailyBalancingRevision } from "@/types";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { withBusiness } from "@/lib/tenant";
import { isMissingRelationError } from "@/lib/writeSession";
import {
  buildCashLedger,
  EMPTY_DAY_FLOW,
  type CashDayFlow,
  type CashDepositRow,
  type CashExpenseRow,
  type CashPaymentRow,
  type CashSaleRow,
  type CashSupplierPaymentRow,
  type CashClientReceiptRow,
  type CashChannelTransferRow,
} from "@/lib/cashLedger";

/** Look up a single day's balancing record (audit snapshot + display). */
export function useDailyBalancing(date?: string) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["daily_balancing", businessId, date],
    queryFn: async () => {
      if (!date) return null as DailyBalancing | null;
      let q = supabase
        .from("daily_balancing")
        .select("*")
        .eq("balance_date", date);
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q.maybeSingle();
      if (error) throw error;
      return data ? mapDailyBalancing(data) : null;
    },
    enabled: !!date,
  });
}

export type DailyBalancingInput = {
  balanceDate: string;
  openingBalance: number;
  cashSales: number;
  cashExpenses: number;
  drawings: number;
  netCashFlow: number;
  depositAmount: number;
  closingBalance: number;
  /** Optional actual cash counted physically in the till at the moment
   *  of balancing. Stored SEPARATELY from the calculated c/d so a till
   *  discrepancy never contaminates the b/f → c/d accounting chain. */
  physicalCashCount?: number | null;
  /** Physical count minus Calculated c/d. Positive = surplus (cash in
   *  till exceeds ledger); negative = shortage. Purely audit metadata. */
  variance?: number | null;
  bankDepositId?: string | null;
  notes?: string | null;
  actor?: { id: string; name: string; role?: string };
};

export function useUpsertDailyBalancing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: DailyBalancingInput) => {
      // Idempotent by (business_id, balance_date) — repeated balancing runs
      // on the same business date UPDATE the audit snapshot rather than
      // inserting duplicate rows. Snapshots are audit records only; the
      // live b/f is always re-derived from the cash ledger.
      const payload = {
        balance_date: p.balanceDate,
        opening_balance: p.openingBalance,
        cash_sales: p.cashSales,
        cash_expenses: p.cashExpenses,
        drawings: p.drawings,
        net_cash_flow: p.netCashFlow,
        deposit_amount: p.depositAmount,
        closing_balance: p.closingBalance,
        physical_cash_count: p.physicalCashCount ?? null,
        variance: p.variance ?? null,
        bank_deposit_id: p.bankDepositId || null,
        notes: p.notes || null,
        created_by: p.actor?.id || null,
        created_by_name: p.actor?.name || null,
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await supabase
        .from("daily_balancing")
        .upsert(withBusiness(payload), { onConflict: "business_id,balance_date" })
        .select()
        .single();
      if (error) throw error;
      return mapDailyBalancing(data);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["daily_balancing"] });
      qc.invalidateQueries({ queryKey: ["daily_balancing_previous"] });
      qc.invalidateQueries({ queryKey: ["daily_balancing_range"] });
    },
  });
}

/**
 * Append one later same-day balancing run.
 *
 * The snapshot row for a date is immutable once created, so a second
 * banking on the same business date cannot rewrite it. Instead the run's
 * cumulative figures land here as a revision; the snapshot stays as the
 * first-run record and the live ledger remains the source of truth.
 */
export function useRecordDailyBalancingRevision() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: DailyBalancingInput): Promise<DailyBalancingRevision> => {
      const payload = {
        balance_date: p.balanceDate,
        opening_balance: p.openingBalance,
        cash_sales: p.cashSales,
        cash_expenses: p.cashExpenses,
        drawings: p.drawings,
        net_cash_flow: p.netCashFlow,
        deposit_amount: p.depositAmount,
        closing_balance: p.closingBalance,
        physical_cash_count: p.physicalCashCount ?? null,
        variance: p.variance ?? null,
        bank_deposit_id: p.bankDepositId || null,
        notes: p.notes || null,
        created_by: p.actor?.id || null,
        created_by_name: p.actor?.name || null,
      };
      const { data, error } = await supabase
        .from("daily_balancing_revisions")
        .insert(withBusiness(payload))
        .select()
        .single();
      if (error) throw error;
      return mapDailyBalancingRevision(data as Record<string, unknown>);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["daily_balancing_revisions"] });
    },
  });
}

/* ------------------------------------------------------------------ *
 * Live cash ledger
 * ------------------------------------------------------------------ */

const PAGE_SIZE = 1000;
/** Hard safety cap — far above any realistic shop history, but prevents
 *  an accidental infinite paging loop on a malformed response. */
const MAX_ROWS = 500_000;

type PageResult<T> = { data: T[] | null; error: unknown };

async function fetchPages<T>(
  fetchPage: (from: number, to: number) => PromiseLike<PageResult<T>>
): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; from < MAX_ROWS; from += PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    const page = data || [];
    rows.push(...page);
    if (page.length < PAGE_SIZE) break;
  }
  return rows;
}

/**
 * Fetch every cash-relevant row up to and including `throughDate`.
 *
 * Timestamp columns use a deliberately wide UTC window and are then
 * filtered by business-local date inside `buildCashLedger`; date-only
 * columns are bounded directly in SQL. Rows are paged because PostgREST
 * caps a single response at 1000 rows — the previous `.limit(50000)`
 * silently truncated the ledger once a shop passed 1000 sales, which was
 * itself a source of b/f "fluctuation".
 */
async function fetchCashRows(
  businessId: string | null,
  throughDate: string
): Promise<{
  payments: CashPaymentRow[];
  sales: CashSaleRow[];
  expenses: CashExpenseRow[];
  deposits: CashDepositRow[];
  supplierPayments: CashSupplierPaymentRow[];
  clientReceipts: CashClientReceiptRow[];
  channelTransfers: CashChannelTransferRow[];
}> {
  // Include two extra UTC days so local-midnight boundaries are never
  // clipped. `buildCashLedger` ignores anything beyond `throughDate`.
  const upper = new Date(throughDate + "T00:00:00.000Z");
  upper.setUTCDate(upper.getUTCDate() + 2);
  const upperIso = upper.toISOString();

  const [payments, sales, expenses, deposits, supplierPayments, clientReceipts, transfers, channelKinds] = await Promise.all([
    fetchPages<CashPaymentRow>((from, to) => {
      let q = supabase
        .from("sale_payments")
        .select("id, sale_id, amount, payment_method, created_at")
        .lt("created_at", upperIso)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    fetchPages<CashSaleRow>((from, to) => {
      let q = supabase
        .from("sales")
        .select("id, amount_paid, payment_method, created_at, voided_at")
        .in("payment_method", ["cash", "partial"])
        .gt("amount_paid", 0)
        .lt("created_at", upperIso)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    fetchPages<CashExpenseRow>((from, to) => {
      let q = supabase
        .from("expenses")
        .select("id, amount, expense_date, payment_method, category")
        .eq("payment_method", "cash")
        .lte("expense_date", throughDate)
        .order("expense_date", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    fetchPages<CashDepositRow>((from, to) => {
      let q = supabase
        .from("bank_deposits")
        .select("id, amount, deposited_at")
        .lte("deposited_at", throughDate)
        .order("deposited_at", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    // Cash paid to suppliers on PO settlement: it leaves the till on the
    // payment date but never became an expense row, so the till ledger
    // must read it from the supplier ledger (signed negative amounts).
    fetchPages<CashSupplierPaymentRow>((from, to) => {
      let q = supabase
        .from("supplier_ledger_entries")
        .select("id, amount, payment_channel, entry_type, created_at")
        .eq("entry_type", "payment")
        .eq("payment_channel", "cash")
        .lt("created_at", upperIso)
        .order("created_at", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    // Client-invoice receipts paid in cash: till money that never became
    // a sale_payment, dated by payment_date.
    fetchPages<CashClientReceiptRow>((from, to) => {
      let q = supabase
        .from("client_invoice_payments")
        .select("id, amount, payment_method, payment_date, cancelled")
        .eq("payment_method", "cash")
        .eq("cancelled", false)
        .lte("payment_date", throughDate)
        .order("payment_date", { ascending: true })
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      return q.range(from, to);
    }),
    // channel_transfers ships in 20261215000011: before it is applied the
    // table does not exist and there can be no transfers, so a missing
    // relation degrades to [] instead of failing the whole till ledger
    // (which left the balancing sheet on permanent loading/zeroes).
    (async () => {
      try {
        return await fetchPages<{ from_channel_id: string; to_channel_id: string; amount: number; fee: number; created_at: string }>(
          (from, to) => {
            let q = supabase
              .from("channel_transfers")
              .select("id, from_channel_id, to_channel_id, amount, fee, created_at")
              .lt("created_at", upperIso)
              .order("created_at", { ascending: true })
              .order("id", { ascending: true });
            if (businessId) q = q.eq("business_id", businessId);
            return q.range(from, to);
          },
        );
      } catch (err) {
        if (isMissingRelationError(err, "channel_transfers")) return [];
        throw err;
      }
    })(),
    (async () => {
      let q = supabase
        .from("payment_channels")
        .select("id, kind")
        .order("id", { ascending: true });
      if (businessId) q = q.eq("business_id", businessId);
      const { data, error } = await q;
      if (error) throw error;
      return (data || []) as { id: string; kind: string }[];
    })(),
  ]);

  // Reduce transfers to their cash legs: out at the gross amount, in net
  // of charges. Transfers between non-cash channels never touch the till.
  const kindById = new Map(channelKinds.map((c) => [c.id, c.kind]));
  const channelTransfers: CashChannelTransferRow[] = [];
  for (const t of transfers) {
    if (kindById.get(t.from_channel_id) === "cash") {
      channelTransfers.push({ kind: "out", amount: t.amount, created_at: t.created_at });
    }
    if (kindById.get(t.to_channel_id) === "cash") {
      channelTransfers.push({
        kind: "in",
        amount: Number(t.amount) - Number(t.fee || 0),
        created_at: t.created_at,
      });
    }
  }

  return { payments, sales, expenses, deposits, supplierPayments, clientReceipts, channelTransfers };
}

export type LiveOpeningBalance = {
  /** Ledger-derived balance brought forward for `date`. */
  openingBalance: number;
  /** Today's cash movements (sales, expenses, drawings, banking). */
  day: CashDayFlow;
  /** Every net movement in the ledger (useful for diagnostics). */
  totalNet: number;
};

/**
 * LIVE-DERIVED Balance b/f for a given business date.
 *
 * The figure is the sum of every net cash movement strictly BEFORE the
 * date, read from the real cash ledger (see `lib/cashLedger`). It does
 * NOT depend on any `daily_balancing` snapshot, so:
 *
 *   • late payments are attributed to the day the cash arrived;
 *   • back-dated expenses/deposits propagate forward automatically;
 *   • repeated same-day balancing never moves the b/f;
 *   • banking multiple times a day never moves the b/f.
 */
export function useLiveOpeningBalance(date?: string) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["live_opening_balance", businessId, date],
    queryFn: async (): Promise<LiveOpeningBalance> => {
      if (!date) {
        return { openingBalance: 0, day: { ...EMPTY_DAY_FLOW }, totalNet: 0 };
      }
      const rows = await fetchCashRows(businessId, date);
      const ledger = buildCashLedger(rows);
      return {
        openingBalance: ledger.openingBalance(date),
        day: ledger.day(date),
        totalNet: ledger.totalNet(),
      };
    },
    enabled: !!date,
    // The ledger only changes when a sale / expense / deposit is written.
    // Those mutations invalidate this key, so a modest poll is enough.
    staleTime: 30_000,
    refetchInterval: POLL.off,
  });
}

