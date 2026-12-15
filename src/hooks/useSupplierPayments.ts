import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useActiveBusiness } from "@/hooks/useBusinesses";
import { POLL } from "@/lib/egress";
import { supabase } from "@/lib/supabase";
import { currentBusinessId } from "@/lib/tenant";
import { isAnonPrivilegeError, requireWriteSession } from "@/lib/writeSession";
import type {
  PaymentChannel,
  PaymentChannelBalance,
  PaymentChannelKind,
  PaymentChannelTransfer,
  SupplierBalance,
  SupplierLedgerEntry,
} from "@/types";

type ChannelRow = {
  id: string;
  code: string;
  name: string;
  kind: PaymentChannelKind;
  active: boolean;
  /** Null when the caller is not cleared to see channel balances. */
  balance: number | null;
};

function mapChannel(row: ChannelRow): PaymentChannelBalance {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    active: row.active,
    balance: row.balance == null ? null : Number(row.balance) || 0,
    openingBalance: 0,
  };
}

export function usePaymentChannelBalances(businessOverride?: string | null) {
  const active = useActiveBusiness();
  const activeBusinessId = active === "none" ? null : active;
  const businessId =
    businessOverride !== undefined ? businessOverride : activeBusinessId;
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
    // Small, money-critical read: never trust a cached balance in the receipt
    // sheet. Refetching three channel rows costs almost nothing.
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: POLL.normal,
  });
}

export function usePaymentChannels() {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["payment_channels", businessId],
    enabled: !!businessId,
    queryFn: async (): Promise<PaymentChannel[]> => {
      if (!businessId) return [];
      const run = (cols: string) =>
        supabase
          .from("payment_channels")
          .select(cols)
          .eq("business_id", businessId)
          .order("kind")
          .order("name");
      let result = await run(
        "id, business_id, code, name, kind, active, opening_balance, phone_number, momo_number, merchant_code, registered_name, created_at, updated_at",
      );
      if (result.error) {
        // Pre-20261215000006 schema: retry without the identifier columns.
        result = await run(
          "id, business_id, code, name, kind, active, opening_balance, phone_number, momo_number, created_at, updated_at",
        );
      }
      if (result.error) throw result.error;
      const data = (result.data || []) as unknown as Record<string, unknown>[];
      return data.map((row) => ({
        id: String(row.id),
        businessId: row.business_id == null ? null : String(row.business_id),
        code: String(row.code),
        name: String(row.name),
        kind: row.kind as PaymentChannelKind,
        openingBalance: Number(row.opening_balance) || 0,
        active: row.active !== false,
        phoneNumber: (row.phone_number as string | null) ?? null,
        momoNumber: (row.momo_number as string | null) ?? null,
        merchantCode: (row.merchant_code as string | null) ?? null,
        registeredName: (row.registered_name as string | null) ?? null,
        createdAt: row.created_at ? String(row.created_at) : undefined,
        updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      }));
    },
    staleTime: 0,
    refetchInterval: POLL.off,
  });
}

export function useUpdateChannelNumbers() {
  const qc = useQueryClient();
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useMutation({
    mutationFn: async ({
      id,
      phoneNumber,
      momoNumber,
      merchantCode,
      registeredName,
    }: {
      id: string;
      phoneNumber?: string;
      momoNumber?: string;
      merchantCode?: string;
      registeredName?: string;
    }) => {
      if (!businessId) throw new Error("Choose a business before saving channel numbers.");
      const update: Record<string, string | null> = {};
      if (phoneNumber !== undefined) update.phone_number = phoneNumber.trim() || null;
      if (momoNumber !== undefined) update.momo_number = momoNumber.trim() || null;
      if (merchantCode !== undefined) update.merchant_code = merchantCode.trim() || null;
      if (registeredName !== undefined) update.registered_name = registeredName.trim() || null;
      if (!Object.keys(update).length) return;
      // Shared write-session guard (see writeSession.ts): with an expired
      // stored session PostgREST runs as anon and the raw 42501 hint
      // ("GRANT ... TO anon") reaches the user. Refresh first, and never
      // grant anon - RLS has no anon policy, so that hint is a sign-in
      // problem, not a privileges problem.
      const sessionMessage =
        "Your session has expired. Sign in again, then save the channel details.";
      await requireWriteSession(sessionMessage);
      const { data, error } = await supabase
        .from("payment_channels")
        .update(update)
        .eq("id", id)
        .eq("business_id", businessId)
        .select("id");
      if (error) {
        if (isAnonPrivilegeError(error)) throw new Error(sessionMessage);
        throw error;
      }
      // RLS can deny the row silently (0 rows updated, no error): never
      // report a save that did not happen.
      if (!data || data.length === 0) {
        throw new Error(
          "Channel details could not be saved: your account is not allowed to edit this channel. Ask an administrator with settings.manage access.",
        );
      }
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["payment_channels"] });
    },
  });
}

export type TransferChannelFundsInput = {
  businessId: string;
  fromChannelId: string;
  toChannelId: string;
  amount: number;
  fee?: number;
  reference?: string | null;
  /** Stable per attempt: the server deduplicates on it, so retries of the
   *  same submit can never post the transfer twice. */
  operationId: string;
};

const TRANSFER_SESSION_MESSAGE =
  "Your session has expired. Sign in again, then transfer the funds.";

export function useTransferChannelFunds() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (input: TransferChannelFundsInput) => {
      await requireWriteSession(TRANSFER_SESSION_MESSAGE);
      const { data, error } = await supabase.rpc("transfer_channel_funds", {
        p_transfer: {
          business_id: input.businessId,
          from_channel_id: input.fromChannelId,
          to_channel_id: input.toChannelId,
          amount: input.amount,
          fee: input.fee || 0,
          reference: input.reference || null,
          operation_id: input.operationId,
        },
      });
      if (error) {
        if (isAnonPrivilegeError(error)) throw new Error(TRANSFER_SESSION_MESSAGE);
        throw error;
      }
      return data as {
        duplicate?: boolean;
        transfer_id?: string;
        received?: number;
        from_balance?: number;
        to_balance?: number;
      } | null;
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["payment_channel_balances"] });
      void qc.invalidateQueries({ queryKey: ["payment_channels"] });
      void qc.invalidateQueries({ queryKey: ["channel_transfers"] });
      // A transfer touching the cash channel moves the till too.
      void qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
      void qc.invalidateQueries({ queryKey: ["daily_balancing"] });
    },
  });
}

/**
 * Channel transfers inside a business-local period window (wide UTC
 * fetch, local-date filtered by the caller), paged completely so a
 * statement period never truncates silently.
 */
export function useChannelTransfersInRange(
  from?: string,
  to?: string,
  enabled = true,
) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: ["channel_transfers", businessId, from, to],
    enabled: enabled && !!businessId && !!from && !!to,
    queryFn: async (): Promise<PaymentChannelTransfer[]> => {
      if (!businessId || !from || !to) return [];
      const start = new Date(`${from}T00:00:00.000Z`);
      start.setUTCDate(start.getUTCDate() - 2);
      const end = new Date(`${to}T00:00:00.000Z`);
      end.setUTCDate(end.getUTCDate() + 3);
      const rows: PaymentChannelTransfer[] = [];
      for (let offset = 0; offset < 500_000; offset += 1000) {
        const { data, error } = await supabase
          .from("channel_transfers")
          .select(
            "id, business_id, from_channel_id, to_channel_id, amount, fee, reference, actor_name, created_at",
          )
          .eq("business_id", businessId)
          .gte("created_at", start.toISOString())
          .lt("created_at", end.toISOString())
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + 999);
        if (error) throw error;
        for (const row of data || []) {
          rows.push({
            id: String(row.id),
            businessId: row.business_id == null ? null : String(row.business_id),
            fromChannelId: String(row.from_channel_id),
            toChannelId: String(row.to_channel_id),
            amount: Number(row.amount) || 0,
            fee: Number(row.fee) || 0,
            reference: row.reference == null ? null : String(row.reference),
            actorName: row.actor_name == null ? null : String(row.actor_name),
            createdAt: String(row.created_at || ""),
          });
        }
        if (!data || data.length < 1000) break;
      }
      return rows;
    },
    refetchInterval: POLL.off,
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
      void qc.invalidateQueries({ queryKey: ["supplier_ledger_entries"] });
      // A cash settlement leaves the till, so the live balancing figures move too.
      void qc.invalidateQueries({ queryKey: ["live_opening_balance"] });
    },
  });
}

function mapSupplierLedgerRow(row: Record<string, unknown>): SupplierLedgerEntry {
  return {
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
  };
}

export function useSupplierLedgerEntries(
  supplierId?: string,
  range?: { from: string; to: string },
) {
  const active = useActiveBusiness();
  const businessId = active === "none" ? null : active;
  return useQuery({
    queryKey: [
      "supplier_ledger_entries",
      businessId,
      supplierId || "all",
      range?.from || "",
      range?.to || "",
    ],
    enabled: !!businessId,
    queryFn: async (): Promise<SupplierLedgerEntry[]> => {
      const COLS =
        "id,business_id,supplier_id,supplier_name,entry_type,purchase_order_id,reference,description,amount,due_date,payment_channel,actor_id,actor_name,created_at";
      if (range) {
        // Period-scoped statements must not silently truncate at an
        // all-history limit: fetch the wide UTC window that covers the
        // business-local period and page through it completely (the
        // caller filters by local date).
        const start = new Date(`${range.from}T00:00:00.000Z`);
        start.setUTCDate(start.getUTCDate() - 2);
        const end = new Date(`${range.to}T00:00:00.000Z`);
        end.setUTCDate(end.getUTCDate() + 3);
        const rows: Record<string, unknown>[] = [];
        for (let from = 0; from < 500_000; from += 1000) {
          let q = supabase
            .from("supplier_ledger_entries")
            .select(COLS)
            .gte("created_at", start.toISOString())
            .lt("created_at", end.toISOString())
            .order("created_at", { ascending: false })
            .order("id", { ascending: false })
            .range(from, from + 999);
          if (businessId) q = q.eq("business_id", businessId);
          if (supplierId) q = q.eq("supplier_id", supplierId);
          const { data, error } = await q;
          if (error) throw error;
          rows.push(...((data || []) as Record<string, unknown>[]));
          if (!data || data.length < 1000) break;
        }
        return rows.map(mapSupplierLedgerRow);
      }
      let query = supabase
        .from("supplier_ledger_entries")
        .select(COLS)
        .order("created_at", { ascending: false })
        .limit(500);
      if (businessId) query = query.eq("business_id", businessId);
      if (supplierId) query = query.eq("supplier_id", supplierId);
      const { data, error } = await query;
      if (error) throw error;
      return (data || []).map((row) => mapSupplierLedgerRow(row as Record<string, unknown>));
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
