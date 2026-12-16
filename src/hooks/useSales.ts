import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { POLL } from "@/lib/egress";
import { patchSalesCache } from "@/lib/salesCache";
import { supabase } from "@/lib/supabase";
import { mapSale, mapSalePayment } from "@/lib/mappers";
import { movementPayload, type StockMovementInput } from "@/lib/stockLedger";
import { toErrorMessage } from "@/lib/utils";
import type {
  Item,
  PaymentMethod,
  SaleLine,
  Settings,
  SalePayment,
} from "@/types";
import { useActiveBranch } from "@/hooks/useBranches";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { useAuth } from "@/hooks/useAuth";
import { autoValidateAttendanceFromSales } from "@/hooks/useAttendance";
import { logAudit } from "@/lib/audit";

/**
 * LEGACY POS CREDIT / PARTIAL-PAYMENT WORKFLOW.
 *
 * POS credit and partial-payment sales live in `sales` + `sale_payments`
 * and remain the authoritative source for the POS/Customer credit view.
 * The new Client Billing module operates on separate tables and does
 * NOT depend on this workflow. The two systems are intentionally kept
 * distinct so POS behavior is preserved unchanged.
 */

/** PostgREST returns at most 1000 rows per request, so anything above that
 *  has to be paged. */
const SALES_PAGE_SIZE = 1000;

export function useSales(limit = 500) {
  // Branch-aware: a specific active branch filters server-side; "all" keeps
  // legacy full-pool behavior. Key includes branch so switching refetches.
  const branch = useActiveBranch();
  const branchId = branch === "all" ? null : branch;
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["sales", businessId, limit, branchId],
    queryFn: async () => {
      // Ordered by `created_at`, which is the real transaction timestamp —
      // imported sales carry their original timestamp, so they interleave
      // with live sales by the day they actually happened, not import day.
      const rows: Record<string, unknown>[] = [];
      for (let offset = 0; limit === 0 || offset < limit; offset += SALES_PAGE_SIZE) {
        const end = limit === 0 ? offset + SALES_PAGE_SIZE - 1 : Math.min(offset + SALES_PAGE_SIZE, limit) - 1;
        let q = supabase
          .from("sales")
          .select("*")
          .order("created_at", { ascending: false })
          // Stable tie-breaker so paging cannot skip/repeat rows that share a
          // timestamp (bulk imports often land whole seconds together).
          .order("id", { ascending: true })
          .range(offset, end);
        if (businessId) q = q.eq("business_id", businessId);
        if (branchId) q = q.eq("branch_id", branchId);
        const { data, error } = await q;
        if (error) throw error;
        const page = (data || []) as Record<string, unknown>[];
        rows.push(...page);
        if (page.length < end - offset + 1) break;
      }
      return rows.map(mapSale);
    },
    // No polling: a sale change arrives through Realtime (useRealtimeSync) and
    // local writes invalidate this key. Refetching 500-5 000 rows on a timer was
    // the single largest source of egress.
    refetchInterval: POLL.off,
  });
}

export function useSalePayments(saleId?: string) {
  return useQuery({
    queryKey: ["sale_payments", saleId],
    queryFn: async () => {
      if (!saleId) return [] as SalePayment[];
      const { data, error } = await supabase
        .from("sale_payments")
        .select("*")
        .eq("sale_id", saleId)
        .order("created_at");
      if (error) throw error;
      return (data || []).map(mapSalePayment);
    },
    enabled: !!saleId,
  });
}

export type CheckoutInput = {
  lines: SaleLine[];
  customerId?: string | null;
  customerName?: string | null;
  orderDiscountPct: number;
  paymentMethod: PaymentMethod;
  /** Mobile-money provider channel, when paymentMethod is mobile_money. */
  paymentChannelId?: string | null;
  cashierId: string | null;
  cashierName: string;
  cashierEmail?: string | null;
  cashierRole?: string | null;
  items: Item[];
  settings: Settings;
  loyaltyRedeemPoints?: number;
  amountPaid?: number; // required for partial/credit
  dueDate?: string | null;
  /** Document number stamped once at creation (R/I + prefix + timestamp).
   *  Carried verbatim through offline queue, retries, and sync replay. */
  documentNumber?: string | null;
  /** Sale timestamp stamped once at creation. The authoritative RPC inserts
   *  every column of the payload explicitly, so this must always be present;
   *  keeping it stable also preserves the real time of a queued offline sale. */
  createdAt?: string | null;
  /** Business captured when the sale was started. Keeps offline replay in the
   *  right workspace even if the user switches business before reconnecting. */
  businessId?: string | null;
  /** UOM master for discrete-quantity enforcement. When present, every
   *  line qty is validated against its LINE unit (§4-7) — the unit the
   *  cart rung it in, which may differ from the item's sale unit. */
  uoms?: Pick<import("@/types").Uom, "code" | "discrete">[];
  /** Conversion table for sale/base-unit stock math. When present,
   *  decrements convert line qtys into base units via the central engine. */
  conversions?: Pick<import("@/types").UnitConversion, "fromUnit" | "toUnit" | "factor">[];
};

export function useCompleteSale() {
  const qc = useQueryClient();
  const activeBusiness = useActiveBusiness();
  const businessId = activeBusiness === "none" ? null : activeBusiness;
  return useMutation({
    mutationFn: async (input: CheckoutInput) => {
      // Stamp the document number once, up front: the same number flows
      // into the offline queue, the local receipt, the server write, and
      // sync replay (stamping is idempotent — a pre-stamped input is kept).
      const { executeSaleWrite, stampCheckoutInput } = await import("@/lib/saleWrite");
      const stamped = stampCheckoutInput(input);
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        const { OfflineQueue } = await import("@/lib/offlineQueue");
        const id = await OfflineQueue.enqueue("sale.complete", stamped, {
          cashier: stamped.cashierName,
        });
        throw new Error(`OFFLINE_QUEUED:${id}`);
      }
      // Single source of truth lives in lib/saleWrite so online checkout
      // and offline-queue replay compute identical numbers and writes.
      return executeSaleWrite(stamped);
    },
    onSuccess: (sale, input) => {
      // The new sale is merged into the cached feeds (the same rule Realtime
      // uses) instead of invalidating them: a full 500-5 000 row refetch after
      // every checkout was pure egress. Derived, small caches still refresh.
      if (sale?.id && businessId) {
        // A refetch started before this patch would overwrite it on arrival.
        void qc.cancelQueries({ queryKey: ["sales", businessId] });
        patchSalesCache(
          qc,
          new Map([[sale.id, { row: sale, event: "INSERT" as const }]]),
          businessId
        );
      } else {
        qc.invalidateQueries({ queryKey: ["sales"] });
      }
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["stock_movements"] });
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["shop_settings"] });
      qc.invalidateQueries({ queryKey: ["loyalty"] });
      qc.invalidateQueries({ queryKey: ["attendance"] });
      // A cashier becomes automatically present only once the day reaches the
      // minimum transaction count. Below that threshold attendance stays manual.
      if (input.cashierId) {
        void autoValidateAttendanceFromSales({
          employeeId: input.cashierId,
          employeeName: input.cashierName,
        })
          .then((validated) => {
            if (validated) qc.invalidateQueries({ queryKey: ["attendance"] });
          })
          .catch(() => undefined);
      }
      // The new sale is a cash movement — the balancing b/f / till must
      // re-derive from the live ledger.
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}

/**
 * Sale payments inside a business-local period window (wide UTC fetch,
 * local-date filtered by the caller). Used by the Mobile Money statement,
 * whose rows must follow the day money actually moved — including later
 * collections on credit/partial sales and void refunds.
 */
export function useSalePaymentsForPeriod(
  from?: string,
  to?: string,
  enabled = true,
) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["sale_payments_period", businessId, from, to],
    enabled: enabled && !!businessId && !!from && !!to,
    queryFn: async (): Promise<SalePayment[]> => {
      if (!businessId || !from || !to) return [];
      const start = new Date(`${from}T00:00:00.000Z`);
      start.setUTCDate(start.getUTCDate() - 2);
      const end = new Date(`${to}T00:00:00.000Z`);
      end.setUTCDate(end.getUTCDate() + 3);
      const run = (cols: string) =>
        supabase
          .from("sale_payments")
          .select(cols)
          .eq("business_id", businessId)
          .gte("created_at", start.toISOString())
          .lt("created_at", end.toISOString())
          .order("created_at", { ascending: true });
      const withChannel =
        "id, sale_id, business_id, amount, payment_method, payment_channel_id, received_by, received_by_name, notes, created_at";
      let result = await run(withChannel);
      if (result.error) {
        // Pre-20261215000003 schema: retry without the attribution column.
        result = await run(
          "id, sale_id, business_id, amount, payment_method, received_by, received_by_name, notes, created_at",
        );
      }
      if (result.error) throw result.error;
      return (result.data || []).map(mapSalePayment);
    },
    refetchInterval: POLL.off,
  });
}

export type AddPaymentInput = {
  saleId: string;
  amount: number;
  paymentMethod: PaymentMethod;
  /** Mobile-money provider channel, when paymentMethod is mobile_money. */
  paymentChannelId?: string | null;
  receivedBy: string | null;
  receivedByName: string;
  notes?: string;
  /** Stable key for one user-initiated collection attempt. */
  idempotencyKey?: string;
};

export function useAddSalePayment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (p: AddPaymentInput) => {
      const { data, error } = await supabase.rpc("add_sale_payment", {
        p_sale_id: p.saleId,
        p_amount: p.amount,
        p_method: p.paymentMethod,
        p_received_by: p.receivedBy,
        p_received_by_name: p.receivedByName,
        p_notes: p.notes || null,
        p_idempotency_key:
          p.idempotencyKey ??
          (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`),
        // Sent only with an attributed provider so collections keep working
        // before 20261215000004 is applied (the 8th RPC argument then exists).
        ...(p.paymentMethod === "mobile_money" && p.paymentChannelId
          ? { p_payment_channel_id: p.paymentChannelId }
          : {}),
      });
      if (error) throw error;
      return mapSale(data as Record<string, unknown>);
    },
    onSuccess: (_data, variables) => {
      qc.invalidateQueries({ queryKey: ["sales"] });
      qc.invalidateQueries({ queryKey: ["sale_payments", variables.saleId] });
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}

export function useVoidSale() {
  const qc = useQueryClient();
  const { profile } = useAuth();
  return useMutation({
    mutationFn: async ({ id, reason }: { id: string; reason?: string }) => {
      // A void is a reversal document, never a deletion:
      //   1. stock goes back through the movement ledger (sale_void)
      //   2. the sale row is marked voided and stays visible/auditable
      //   3. the financial trail is unwound (customer spend + loyalty)
      // Reports and the cash ledger exclude voided rows.
      const { data: raw, error: readErr } = await supabase
        .from("sales")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (readErr) throw readErr;
      if (!raw) throw new Error("Sale not found");
      if (raw.voided_at) throw new Error("This sale is already voided");

      const sale = mapSale(raw);
      // The database reverses the original sale movement rows exactly. The
      // browser must not reconstruct stock using today's BOM/UOM catalogue.
      const { data: originalMovements, error: movementReadError } = await supabase
        .from("stock_movements")
        .select("item_id, qty_base, source_line, unit_cost, business_id, branch_id")
        .eq("source_type", "sale")
        .eq("source_id", id);
      if (movementReadError) throw movementReadError;
      // Reverse exactly what the sale removed. This is a fallback for older
      // installs whose void_sale still posts the browser payload; the newer
      // server function rebuilds the same rows itself and ignores this list.
      const movements: StockMovementInput[] = (originalMovements || [])
        .filter((m) => !!m.item_id)
        .map((m) => ({
          itemId: m.item_id as string,
          qtyBase: -Number(m.qty_base || 0),
          unitCost: m.unit_cost == null ? null : Number(m.unit_cost),
          sourceType: "sale_void",
          sourceId: id,
          sourceLine: Number(m.source_line || 0),
          occurredAt: new Date().toISOString(),
          actorId: profile?.id ?? null,
          actorName: profile?.name ?? null,
          reason: `Voided sale ${sale.number} - stock returned`,
          businessId: m.business_id ?? null,
          branchId: m.branch_id ?? null,
        }));

      // Preferred path: the server verifies `sales.void` AND marks the
      // document voided in the same transaction as the stock return, so the
      // UI gate is not the only control.
      const rpc = await supabase.rpc("void_sale", {
        p_sale_id: id,
        p_reason: reason ?? null,
        p_movements: movementPayload(movements),
      });
      if (rpc.error) {
        throw new Error(toErrorMessage(rpc.error, "Could not void this sale"));
      }

      await logAudit(
        profile ? { id: profile.id, name: profile.name, role: profile.role } : null,
        "sale.void",
        "sale",
        id,
        {
          number: sale.number,
          total: sale.total,
          customer: sale.customerName,
          reason: reason || null,
          stock_restored: movements,
        }
      );
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["sales"] });
      qc.invalidateQueries({ queryKey: ["items"] });
      qc.invalidateQueries({ queryKey: ["stock_movements"] });
      qc.invalidateQueries({ queryKey: ["stock_adjustments"] });
      qc.invalidateQueries({ queryKey: ["customers"] });
      qc.invalidateQueries({ queryKey: ["loyalty"] });
      qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}
