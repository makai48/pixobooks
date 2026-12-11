import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { currentBusinessId } from "@/lib/tenant";
import type {
  PaymentChannelBalance,
  PaymentChannelKind,
  SupplierBalance,
  SupplierLedgerEntry,
} from "@/types";

type ChannelRow = {
  id: string;
  code: string;
  name: string;
  kind: PaymentChannelKind;
  active: boolean;
  balance: number;
};

function mapChannel(row: ChannelRow): PaymentChannelBalance {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    active: row.active,
    balance: Number(row.balance) || 0,
    openingBalance: 0,
  };
}

export function usePaymentChannelBalances() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["payment_channel_balances", businessId],
    enabled: !!businessId,
    queryFn: async () => {
      if (!businessId) return [];
      const { data, error } = await supabase.rpc("payment_channel_balances", {
        p_business: businessId,
      });
      if (error) throw error;
      return ((data || []) as ChannelRow[]).map(mapChannel);
    },
    retry: false,
    refetchInterval: POLL.normal,
  });
}

export function useSupplierBalances() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["supplier_balances", businessId],
    enabled: !!businessId,
    queryFn: async (): Promise<SupplierBalance[]> => {
      if (!businessId) return [];
      const { data, error } = await supabase.rpc("supplier_balances", {
        p_business: businessId,
      });
      if (error) throw error;
      return (data || []).map((row: Record<string, unknown>) => ({
        supplierKey: String(row.supplier_key),
        supplierId: row.supplier_id == null ? null : String(row.supplier_id),
        supplierName: String(row.supplier_name || "Supplier"),
        balance: Number(row.balance) || 0,
        overdue: Number(row.overdue) || 0,
        current: Number(row.current_bucket) || 0,
        days1To30: Number(row.days_1_30) || 0,
        days31To60: Number(row.days_31_60) || 0,
        days61To90: Number(row.days_61_90) || 0,
        daysOver90: Number(row.days_over_90) || 0,
      }));
    },
    retry: false,
    refetchInterval: POLL.normal,
  });
}

export function useSettleSupplierPayment() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (payment: Record<string, unknown>) => {
      const { data, error } = await supabase.rpc("settle_supplier_payment", {
        p_payment: payment,
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["supplier_balances"] });
      void qc.invalidateQueries({ queryKey: ["payment_channel_balances"] });
    },
  });
}

export function useSupplierLedgerEntries(supplierId?: string) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["supplier_ledger_entries", businessId, supplierId || "all"],
    enabled: !!businessId,
    queryFn: async (): Promise<SupplierLedgerEntry[]> => {
      let query = supabase
        .from("supplier_ledger_entries")
        .select(
          "id,business_id,supplier_id,supplier_name,entry_type,purchase_order_id,reference,description,amount,due_date,payment_channel,actor_id,actor_name,created_at",
        )
        .order("created_at", { ascending: false })
        .limit(500);
      if (businessId) query = query.eq("business_id", businessId);
      if (supplierId) query = query.eq("supplier_id", supplierId);
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map((row: Record<string, unknown>) => ({
        id: String(row.id),
        businessId: row.business_id == null ? null : String(row.business_id),
        supplierId: row.supplier_id == null ? null : String(row.supplier_id),
        supplierName: String(row.supplier_name || "Supplier"),
        entryType: row.entry_type as SupplierLedgerEntry["entryType"],
        purchaseOrderId:
          row.purchase_order_id == null ? null : String(row.purchase_order_id),
        reference: row.reference == null ? null : String(row.reference),
        description: row.description == null ? null : String(row.description),
        amount: Number(row.amount) || 0,
        dueDate: row.due_date == null ? null : String(row.due_date),
        paymentChannel:
          row.payment_channel == null ? null : String(row.payment_channel),
        actorId: row.actor_id == null ? null : String(row.actor_id),
        actorName: row.actor_name == null ? null : String(row.actor_name),
        createdAt: String(row.created_at || ""),
      }));
    },
    refetchInterval: POLL.off,
  });
}

export function newPaymentOperationId(prefix = "supplier-payment") {
  const id =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}:${id}`;
}

export function activeBusinessForPayment() {
  return currentBusinessId();
}
