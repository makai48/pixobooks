import { useMemo, useState, useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Landmark,
  Banknote,
  TrendingUp,
  Plus,
  X,
  Trash2,
  Wallet,
  Repeat,
  ArrowDownRight,
  ArrowUpRight,
  ArrowRightLeft,
  ArrowLeftRight,
  Scale,
  Smartphone,
  Pencil,
  CheckCircle2,
  Info,
  ReceiptText,
} from "lucide-react";
import { toast } from "sonner";
import { useSales, useSalePaymentsForPeriod } from "@/hooks/useSales";
import { useExpenses } from "@/hooks/useExpenses";
import { usePurchaseOrders } from "@/hooks/usePurchaseOrders";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useAuth } from "@/hooks/useAuth";
import {
  useBankDeposits,
  useCreateBankDeposit,
  useBankingReconciliations,
  usePostBankingReconciliation,
  useMostRecentBankAccount,
} from "@/hooks/useBankDeposits";
import {
  useStandingOrders,
  useUpsertStandingOrder,
  useDeleteStandingOrder,
} from "@/hooks/useStandingOrders";
import {
  useUpsertDailyBalancing,
  useRecordDailyBalancingRevision,
  useDailyBalancing,
  useLiveOpeningBalance,
} from "@/hooks/useDailyBalancing";
import {
  effectiveBankingValues,
  bankingValuesChanged,
  isReconciliationEntry,
  latestReconciliationFor,
} from "@/lib/bankingReconciliation";
import { useDialogA11y } from "@/lib/useDialogA11y";
import {
  useClientInvoicePayments,
  useClientReceivablesTotals,
} from "@/hooks/useClients";
import {
  useChannelTransfersInRange,
  usePaymentChannelBalances,
  usePaymentChannels,
  useSupplierLedgerEntries,
  useUpdateChannelNumbers,
} from "@/hooks/useSupplierPayments";
import ChannelTransferModal from "@/components/features/finance/ChannelTransferModal";
import {
  isMerchantMomoChannel,
  mobileMoneyLabel,
  paymentChannelLabel,
  sortMobileMoneyChannels,
} from "@/lib/paymentChannels";
import { cn, formatCurrency, formatDate, formatDateTime, formatMoney, formatQuantity, todayISO, localISODate, toErrorMessage } from "@/lib/utils";
import GlassSelect from "@/components/ui/GlassSelect";
import AmountInput from "@/components/ui/AmountInput";
import GlassDatePicker from "@/components/ui/GlassDatePicker";
import StatCard from "@/components/ui/StatCard";
import MoneyText from "@/components/ui/MoneyText";
import type { PaymentChannel, StandingOrder, StandingOrderKind, StandingOrderFrequency, BankDeposit, SupplierLedgerEntry } from "@/types";
import { MONTH_NAMES } from "@/types";
import { EMPTY_DAY_FLOW, effectiveBankedToday } from "@/lib/cashLedger";
import VatWorkbook from "@/components/features/finance/VatWorkbook";
import "./financial-statements.css";

type Tab = "cashbook" | "momo" | "bank" | "pnl" | "vat" | "orders";

/** Tabs shown in Financial Statements, in order. Each one is gated by its own
 *  `finance.*.view` permission (see the component below). */
const FINANCE_TABS: {
  k: Tab;
  label: string;
  short: string;
  icon: import("lucide-react").LucideIcon;
}[] = [
  { k: "cashbook", label: "Cashbook", short: "Cash", icon: Banknote },
  { k: "momo", label: "Mobile Money", short: "MoMo", icon: Smartphone },
  { k: "bank", label: "Bank Statement", short: "Bank", icon: Landmark },
  { k: "pnl", label: "Profit & Loss", short: "P&L", icon: TrendingUp },
  { k: "vat", label: "VAT Return", short: "VAT", icon: ReceiptText },
  { k: "orders", label: "Standing Orders & Loans", short: "Orders", icon: Repeat },
];

/** Payment-channel codes whose supplier payments belong on the MoMo ledger. */
const MOMO_CODES: string[] = ["mobile_money", "mtn_momo", "airtel_money"];

export default function FinancialStatements() {
  const { profile, can } = useAuth();
  const { data: sales = [] } = useSales(5000);
  const { data: settings } = useShopSettings();
  const [now] = useState(() => new Date());
  const [month, setMonth] = useState(now.getMonth());
  const [year, setYear] = useState(now.getFullYear());
  /** Statement period defaults to Today (per policy). "month" switches
   *  to the month/year pickers for historical statements. */
  const [periodMode, setPeriodMode] = useState<"today" | "month">("today");

  /* Granular finance access. The legacy umbrella keys (`finance.view` /
   * `finance.manage`) are honoured as fallbacks so every employee that had
   * access before the split keeps exactly the same tabs and buttons. */
  const canCashbook = can("finance.cashbook.view") || can("finance.view");
  const canMomo =
    can("finance.momo.view") || can("finance.channels.view") || can("finance.view");
  const canBank =
    can("finance.bank.view") ||
    can("finance.bank.manage") ||
    can("finance.bank.delete") ||
    can("finance.view");
  const canPnl = can("finance.pnl.view") || can("finance.view");
  const canVat = can("finance.vat.view") || can("finance.pnl.view") || can("finance.view");
  const canOrders =
    can("finance.orders.view") ||
    can("finance.orders.manage") ||
    can("finance.orders.delete") ||
    can("finance.view");
  const canRecordBanking = can("finance.bank.manage") || can("finance.manage");
  const canReconcileBanking = can("finance.bank.reconcile");
  const canManageOrders = can("finance.orders.manage") || can("finance.manage");
  const canDeleteOrders = can("finance.orders.delete") || can("finance.manage");

  const allowedTabs = useMemo(
    () =>
      FINANCE_TABS.filter((t) =>
        t.k === "cashbook"
          ? canCashbook
          : t.k === "momo"
            ? canMomo
            : t.k === "bank"
            ? canBank
            : t.k === "pnl"
              ? canPnl
              : t.k === "vat"
                ? canVat
                : canOrders
      ),
    [canCashbook, canMomo, canBank, canPnl, canVat, canOrders]
  );

  const [tab, setTab] = useState<Tab>(() => allowedTabs[0]?.k ?? "cashbook");
  const [balancingOpen, setBalancingOpen] = useState(false);
  const [transferOpen, setTransferOpen] = useState(false);
  const [orderOpen, setOrderOpen] = useState(false);
  const [editOrder, setEditOrder] = useState<StandingOrder | null>(null);
  const [reconcileDeposit, setReconcileDeposit] = useState<BankDeposit | null>(null);

  // Permissions can change while the page is open (another admin edits them).
  // Never leave the user parked on a tab they can no longer see.
  useEffect(() => {
    if (allowedTabs.length && !allowedTabs.some((t) => t.k === tab)) {
      setTab(allowedTabs[0].k);
    }
  }, [allowedTabs, tab]);

  const today = todayISO();
  const from =
    periodMode === "today"
      ? today
      : localISODate(new Date(year, month, 1));
  const to =
    periodMode === "today"
      ? today
      : localISODate(new Date(year, month + 1, 0));
  const { data: expenses = [] } = useExpenses({ from, to });
  const { data: purchaseOrders = [] } = usePurchaseOrders();
  const { data: deposits = [] } = useBankDeposits(from, to);
  const { data: reconciliations = [] } = useBankingReconciliations();
  const { data: orders = [] } = useStandingOrders();
  const { data: paymentChannels = [] } = usePaymentChannels();
  const { data: channelBalances = [] } = usePaymentChannelBalances();
  const { data: supplierLedger = [] } = useSupplierLedgerEntries(undefined, {
    from,
    to,
  });
  const { data: channelTransfers = [] } = useChannelTransfersInRange(
    from,
    to,
    canCashbook || canBank || canMomo,
  );
  const channelById = useMemo(
    () => new Map(paymentChannels.map((c) => [c.id, c] as const)),
    [paymentChannels],
  );
  const channelLabelById = useMemo(
    () =>
      new Map(
        paymentChannels.map((c) => [c.id, paymentChannelLabel(c)] as const),
      ),
    [paymentChannels],
  );
  const purchaseById = useMemo(
    () => new Map(purchaseOrders.map((po) => [po.id, po] as const)),
    [purchaseOrders],
  );
  const { data: periodSalePayments = [] } = useSalePaymentsForPeriod(
    from,
    to,
    canMomo,
  );
  const { data: clientInvoicePayments = [] } = useClientInvoicePayments({
    from,
    to,
  });
  const currency = settings?.currency || "USD";
  const ledger = useClientReceivablesTotals();

  const years = useMemo(() => {
    const y: number[] = [];
    for (let i = now.getFullYear() - 5; i <= now.getFullYear() + 1; i++) y.push(i);
    return y;
  }, [now]);

  // Filter by LOCAL business date (not UTC .slice) so late-evening
  // sales stay attributed to the correct business day.
  const salesInMonth = useMemo(() => sales.filter((s) => {
    if (s.voidedAt) return false;
    const d = localISODate(s.createdAt);
    return d >= from && d <= to;
  }), [sales, from, to]);

  const expInMonth = useMemo(() => expenses.filter((e) => e.expenseDate >= from && e.expenseDate <= to), [expenses, from, to]);

  type Row = {
    date: string;
    ref: string;
    description: string;
    subdescription?: string;
    debit: number;
    credit: number;
  };

  const purchaseDescription = (entry: SupplierLedgerEntry) => {
    const po = entry.purchaseOrderId ? purchaseById.get(entry.purchaseOrderId) : undefined;
    const lines = po?.lines || [];
    const parts = lines.map((line) => {
      const quantity = Number(
        line.receivedEnteredQty ?? line.receivedQty ?? line.qty ?? 0,
      );
      const unit = line.receivedUnit || line.unit || "unit";
      const itemName = line.name || "item";
      const unitLabel = unit.replace(/^\w/, (c) => c.toUpperCase());
      return `Purchased ${formatQuantity(quantity)} ${unitLabel}${quantity === 1 ? "" : unitLabel.endsWith("s") ? "" : "s"} of ${itemName}`;
    });
    return {
      description:
        parts.length > 0
          ? parts.join("; ")
          : `Purchased goods for ${po?.number || entry.reference || "purchase"}`,
      subdescription: `from: ${entry.supplierName}`,
    };
  };

  const cashRows: Row[] = useMemo(() => {
    const rows: Row[] = [];
    for (const s of salesInMonth) {
      if (s.paymentMethod === "cash" && s.amountPaid > 0) {
        rows.push({ date: localISODate(s.createdAt), ref: s.number, description: `Cash sale · ${s.customerName || "Walk-in"}`, debit: s.amountPaid, credit: 0 });
      }
      if (s.paymentMethod === "partial" && s.amountPaid > 0) {
        rows.push({ date: localISODate(s.createdAt), ref: s.number, description: `Cash portion · ${s.customerName || "Walk-in"}`, debit: s.amountPaid, credit: 0 });
      }
    }
    for (const e of expInMonth) {
      if (e.paymentMethod === "cash") {
        rows.push({ date: e.expenseDate, ref: e.id.slice(0, 6).toUpperCase(), description: `${e.category} · ${e.description}`, debit: 0, credit: e.amount });
      }
    }
    for (const d of deposits) {
      rows.push({ date: d.depositedAt, ref: (d.reference || d.id).slice(0, 8), description: `Banking to ${d.bankName || "bank"}`, debit: 0, credit: d.amount });
    }
    // Cash paid to suppliers on PO settlement leaves the till without an
    // expense row; without this the Cashbook balance never moves for it
    // (the Mobile Money tab already lists its supplier payments).
    for (const entry of supplierLedger) {
      if (entry.entryType !== "payment" || entry.paymentChannel !== "cash") continue;
      const day = localISODate(entry.createdAt);
      if (day < from || day > to) continue;
      const purchase = purchaseDescription(entry);
      rows.push({ date: day, ref: entry.reference || entry.id.slice(0, 6).toUpperCase(), ...purchase, debit: 0, credit: Math.abs(entry.amount) });
    }
    // Client-invoice cash receipts arrive in the till without a sale row.
    for (const cp of clientInvoicePayments) {
      if (cp.cancelled || String(cp.paymentMethod || "").toLowerCase() !== "cash") continue;
      if (cp.paymentDate < from || cp.paymentDate > to) continue;
      rows.push({ date: cp.paymentDate, ref: cp.number || cp.id.slice(0, 6).toUpperCase(), description: "Client payment · Cash", debit: cp.amount, credit: 0 });
    }
    for (const t of channelTransfers) {
      const day = localISODate(t.createdAt);
      if (day < from || day > to) continue;
      if (channelById.get(t.fromChannelId)?.kind === "cash") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer to ${channelLabelById.get(t.toChannelId) || "channel"}${t.fee > 0 ? ` · charges ${formatCurrency(t.fee, currency)}` : ""}`, debit: 0, credit: t.amount });
      }
      if (channelById.get(t.toChannelId)?.kind === "cash") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer from ${channelLabelById.get(t.fromChannelId) || "channel"}`, debit: t.amount - t.fee, credit: 0 });
      }
    }
    return rows.sort((a, b) => a.date.localeCompare(b.date));
  }, [salesInMonth, expInMonth, deposits, supplierLedger, clientInvoicePayments, channelTransfers, channelById, channelLabelById, currency, from, to]);

  const cashTotals = cashRows.reduce((a, r) => ({ debit: a.debit + r.debit, credit: a.credit + r.credit }), { debit: 0, credit: 0 });
  const cashBalance = cashTotals.debit - cashTotals.credit;

  const bankRows: Row[] = useMemo(() => {
    const rows: Row[] = [];
    for (const s of salesInMonth) {
      if ((s.paymentMethod === "card" || s.paymentMethod === "transfer") && s.amountPaid > 0) {
        rows.push({ date: localISODate(s.createdAt), ref: s.number, description: `${s.paymentMethod === "card" ? "Card" : "Transfer"} · ${s.customerName || "Walk-in"}`, debit: s.amountPaid, credit: 0 });
      }
    }
    for (const d of deposits) {
      rows.push({ date: d.depositedAt, ref: (d.reference || d.id).slice(0, 8), description: `Cash deposit from till`, debit: d.amount, credit: 0 });
    }
    for (const e of expInMonth) {
      if (e.paymentMethod === "card" || e.paymentMethod === "transfer") {
        rows.push({ date: e.expenseDate, ref: e.id.slice(0, 6).toUpperCase(), description: `${e.category} · ${e.description}`, debit: 0, credit: e.amount });
      }
    }
    // Bank-paid supplier settlements, same omission as the Cashbook.
    for (const entry of supplierLedger) {
      if (entry.entryType !== "payment" || entry.paymentChannel !== "bank") continue;
      const day = localISODate(entry.createdAt);
      if (day < from || day > to) continue;
      const purchase = purchaseDescription(entry);
      rows.push({ date: day, ref: entry.reference || entry.id.slice(0, 6).toUpperCase(), ...purchase, debit: 0, credit: Math.abs(entry.amount) });
    }
    // Client-invoice card/transfer receipts land in the bank account.
    for (const cp of clientInvoicePayments) {
      if (cp.cancelled) continue;
      const method = String(cp.paymentMethod || "").toLowerCase();
      if (method !== "card" && method !== "transfer" && method !== "bank") continue;
      if (cp.paymentDate < from || cp.paymentDate > to) continue;
      rows.push({ date: cp.paymentDate, ref: cp.number || cp.id.slice(0, 6).toUpperCase(), description: `Client payment · ${method === "card" ? "Card" : "Transfer"}`, debit: cp.amount, credit: 0 });
    }
    for (const t of channelTransfers) {
      const day = localISODate(t.createdAt);
      if (day < from || day > to) continue;
      if (channelById.get(t.fromChannelId)?.kind === "bank") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer to ${channelLabelById.get(t.toChannelId) || "channel"}${t.fee > 0 ? ` · charges ${formatCurrency(t.fee, currency)}` : ""}`, debit: 0, credit: t.amount });
      }
      if (channelById.get(t.toChannelId)?.kind === "bank") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer from ${channelLabelById.get(t.fromChannelId) || "channel"}`, debit: t.amount - t.fee, credit: 0 });
      }
    }
    return rows.sort((a, b) => a.date.localeCompare(b.date));
  }, [salesInMonth, expInMonth, deposits, supplierLedger, clientInvoicePayments, channelTransfers, channelById, channelLabelById, currency, from, to]);

  const bankTotals = bankRows.reduce((a, r) => ({ debit: a.debit + r.debit, credit: a.credit + r.credit }), { debit: 0, credit: 0 });
  const bankBalance = bankTotals.debit - bankTotals.credit;

  const momoRows: Row[] = useMemo(() => {
    const rows: Row[] = [];
    const channelName = (id?: string | null) => {
      const channel = id ? paymentChannels.find((c) => c.id === id) : undefined;
      return channel ? mobileMoneyLabel(channel) : undefined;
    };
    const anySaleById = new Map(sales.map((s) => [s.id, s]));
    // Payments are the ledger: a POS tender, a later collection on a
    // credit/partial sale, and a void refund each land on the day the
    // money actually moved (the same culture as daily balancing).
    const paidSaleIds = new Set<string>();
    for (const p of periodSalePayments) {
      const method = String(p.paymentMethod || "").toLowerCase();
      const isMobile =
        method === "mobile_money" || method === "momo" || !!p.paymentChannelId;
      if (!isMobile) continue;
      const day = localISODate(p.createdAt);
      if (day < from || day > to) continue;
      if (p.saleId) paidSaleIds.add(p.saleId);
      const sale = p.saleId ? anySaleById.get(p.saleId) : undefined;
      const provider = channelName(p.paymentChannelId);
      const ref = sale?.number || p.id.slice(0, 6).toUpperCase();
      if (p.amount >= 0) {
        rows.push({ date: day, ref, description: `Mobile money${provider ? ` · ${provider}` : ""} · ${sale?.customerName || p.receivedByName || "Walk-in"}`, debit: p.amount, credit: 0 });
      } else {
        rows.push({ date: day, ref, description: p.notes || `Mobile money refund${provider ? ` · ${provider}` : ""}`, debit: 0, credit: Math.abs(p.amount) });
      }
    }
    // Legacy mobile sales with no payment row fall back to amount_paid.
    for (const s of salesInMonth) {
      if (s.paymentMethod === "mobile_money" && s.amountPaid > 0 && !paidSaleIds.has(s.id)) {
        rows.push({ date: localISODate(s.createdAt), ref: s.number, description: `Mobile money · ${s.customerName || "Walk-in"}`, debit: s.amountPaid, credit: 0 });
      }
    }
    for (const cp of clientInvoicePayments) {
      if (cp.cancelled) continue;
      const method = String(cp.paymentMethod || "").toLowerCase();
      if (method !== "mobile_money" && method !== "momo" && !cp.paymentChannelId) continue;
      if (cp.paymentDate < from || cp.paymentDate > to) continue;
      const provider = channelName(cp.paymentChannelId);
      rows.push({ date: cp.paymentDate, ref: cp.number || cp.id.slice(0, 6).toUpperCase(), description: `Client payment${provider ? ` · ${provider}` : ""} · Mobile Money`, debit: cp.amount, credit: 0 });
    }
    for (const e of expInMonth) {
      if (e.paymentMethod === "mobile_money") {
        const provider = channelName(e.paymentChannelId);
        rows.push({ date: e.expenseDate, ref: e.id.slice(0, 6).toUpperCase(), description: `${e.category}${provider ? ` · ${provider}` : ""} · ${e.description}`, debit: 0, credit: e.amount });
      }
    }
    for (const entry of supplierLedger) {
      if (entry.entryType !== "payment") continue;
      if (!entry.paymentChannel || !MOMO_CODES.includes(entry.paymentChannel)) continue;
      const day = localISODate(entry.createdAt);
      if (day < from || day > to) continue;
      const purchase = purchaseDescription(entry);
      rows.push({ date: day, ref: entry.reference || entry.id.slice(0, 6).toUpperCase(), ...purchase, debit: 0, credit: Math.abs(entry.amount) });
    }
    for (const t of channelTransfers) {
      const day = localISODate(t.createdAt);
      if (day < from || day > to) continue;
      const fromCh = channelById.get(t.fromChannelId);
      const toCh = channelById.get(t.toChannelId);
      if (fromCh?.kind === "mobile_money") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer to ${channelLabelById.get(t.toChannelId) || "channel"}${t.fee > 0 ? ` · charges ${formatCurrency(t.fee, currency)}` : ""}`, debit: 0, credit: t.amount });
      }
      if (toCh?.kind === "mobile_money") {
        rows.push({ date: day, ref: t.reference || t.id.slice(0, 6).toUpperCase(), description: `Transfer from ${channelLabelById.get(t.fromChannelId) || "channel"}`, debit: t.amount - t.fee, credit: 0 });
      }
    }
    return rows.sort((a, b) => a.date.localeCompare(b.date));
  }, [sales, salesInMonth, periodSalePayments, clientInvoicePayments, expInMonth, supplierLedger, paymentChannels, channelTransfers, channelById, channelLabelById, currency, from, to]);

  const momoTotals = momoRows.reduce((a, r) => ({ debit: a.debit + r.debit, credit: a.credit + r.credit }), { debit: 0, credit: 0 });
  const momoBalance = momoTotals.debit - momoTotals.credit;
  const momoChannels = useMemo(
    () =>
      sortMobileMoneyChannels(
        paymentChannels.filter((channel) => channel.kind === "mobile_money"),
      ),
    [paymentChannels],
  );
  const canSeeChannelBalances = can("finance.channels.view") || can("settings.manage");
  const canTransfer =
    can("finance.transfer") ||
    can("finance.till") ||
    can("finance.manage") ||
    can("settings.manage");
  const canManageChannelNumbers = can("settings.manage");

  const revenue = salesInMonth.reduce((s, x) => s + x.total, 0);
  const cogs = salesInMonth.reduce((s, x) => s + x.cost, 0);
  const gross = revenue - cogs;
  const totalExp = expInMonth.reduce((s, e) => s + e.amount, 0);
  const expByCategory = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of expInMonth) m.set(e.category, (m.get(e.category) || 0) + e.amount);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [expInMonth]);
  const net = gross - totalExp;

  return (
    <div className="p-2.5 md:p-6 space-y-2 md:space-y-4">
      <div className="paper-card p-2.5 md:p-4 flex flex-col md:flex-row md:items-center gap-1.5 md:gap-3">
        <div className="flex items-center gap-1.5 text-ink-mute shrink-0">
          <Landmark className="w-3.5 h-3.5 md:w-4 md:h-4" />
          <span className="label text-[7px] md:text-[11px] whitespace-nowrap">Statement period</span>
        </div>
        <div className="flex items-center gap-1 md:gap-2 md:flex-1 flex-wrap">
          <button
            type="button"
            onClick={() => setPeriodMode("today")}
            className={cn(
              "chip border px-2 h-6 text-[9px] md:text-[10px] transition",
              periodMode === "today"
                ? "bg-ink text-paper border-ink"
                : "border-line hover:border-ink"
            )}
          >
            Today
          </button>
          <button
            type="button"
            onClick={() => setPeriodMode("month")}
            className={cn(
              "chip border px-2 h-6 text-[9px] md:text-[10px] transition",
              periodMode === "month"
                ? "bg-ink text-paper border-ink"
                : "border-line hover:border-ink"
            )}
          >
            Month
          </button>
          {periodMode === "month" && (
            <>
              <GlassSelect
                value={String(month)}
                onChange={(v) => setMonth(Number(v))}
                ariaLabel="Statement month"
                options={MONTH_NAMES.map((m, i) => ({ value: String(i), label: m }))}
                className="input input-sm select-glass max-md:px-1.5"
              />
              <GlassSelect
                value={String(year)}
                onChange={(v) => setYear(Number(v))}
                ariaLabel="Statement year"
                options={years.map((y) => ({ value: String(y), label: String(y) }))}
                className="input input-sm select-glass max-md:px-1.5"
              />
            </>
          )}
        </div>
        {(canRecordBanking || canManageOrders || canTransfer) && (
          <div className="flex gap-1 md:gap-2 flex-wrap">
            {canTransfer && (
              <button onClick={() => setTransferOpen(true)} className="btn btn-outline btn-sm">
                <ArrowLeftRight className="w-3.5 h-3.5 md:w-4 md:h-4" />
                <span className="hidden sm:inline">Transfer funds</span>
                <span className="sm:hidden">Transfer</span>
              </button>
            )}
            {canRecordBanking && (
              <button onClick={() => setBalancingOpen(true)} className="btn btn-accent btn-sm">
                <Scale className="w-3.5 h-3.5 md:w-4 md:h-4" />
                <span className="hidden sm:inline">Daily Balancing &amp; Banking</span>
                <span className="sm:hidden">Balancing</span>
              </button>
            )}
            {canManageOrders && (
              <button onClick={() => { setEditOrder(null); setOrderOpen(true); }} className="btn btn-outline btn-sm">
                <Repeat className="w-3.5 h-3.5 md:w-4 md:h-4" />
                <span className="hidden sm:inline">Standing / Loan</span>
                <span className="sm:hidden">Standing</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Client Billing receivables summary — sourced from client_invoices */}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-1.5 md:gap-3">
        <StatCard
          label="Client AR (billed)"
          value={formatMoney(ledger.totalReceivable, currency)}
          fullValue={formatCurrency(ledger.totalReceivable, currency)}
          tone={ledger.totalReceivable > 0 ? "success" : undefined}
        />
        <StatCard
          label="Overdue AR"
          value={formatMoney(ledger.overdue, currency)}
          fullValue={formatCurrency(ledger.overdue, currency)}
          tone={ledger.overdue > 0 ? "danger" : undefined}
        />
        <StatCard
          label="Billed this month"
          value={formatMoney(ledger.billedThisMonth, currency)}
          fullValue={formatCurrency(ledger.billedThisMonth, currency)}
        />
        <StatCard
          label="Paid this month"
          value={formatMoney(ledger.paidThisMonth, currency)}
          fullValue={formatCurrency(ledger.paidThisMonth, currency)}
          tone="success"
        />
      </div>

      {allowedTabs.length === 0 ? (
        <div className="paper-card p-6 text-center text-ink-mute text-sm">
          You do not have permission to view any finance statement. Ask an admin
          for cashbook, mobile money, bank, P&amp;L, VAT or orders access.
        </div>
      ) : (
      <div className="paper-card overflow-hidden">
        <div className="border-b flex overflow-x-auto scrollbar-none">
          {allowedTabs.map(({ k, label, short, icon: Icon }) => (
            <button key={k} onClick={() => setTab(k)} className={cn("px-2.5 md:px-4 h-9 md:h-12 flex items-center gap-1 md:gap-2 text-[10px] md:text-sm font-semibold border-b-2 transition whitespace-nowrap", tab === k ? "border-magenta-reg text-magenta-reg" : "border-transparent text-ink-mute hover:text-ink")}>
              <Icon className="w-3 h-3 md:w-4 md:h-4" />
              <span className="md:hidden">{short}</span>
              <span className="hidden md:inline">{label}</span>
            </button>
          ))}
        </div>

        <div className="p-2 md:p-4">
          {tab === "cashbook" && (
            <LedgerTable rows={cashRows} debitLabel="Cash in" creditLabel="Cash out" totals={cashTotals} balance={cashBalance} currency={currency} balanceLabel="Cash on hand" />
          )}
          {tab === "momo" && (
            <MobileMoneyView
              channels={momoChannels}
              balances={channelBalances}
              rows={momoRows}
              totals={momoTotals}
              balance={momoBalance}
              currency={currency}
              canSeeBalances={canSeeChannelBalances}
              canManageNumbers={canManageChannelNumbers}
            />
          )}
          {tab === "bank" && (
            <LedgerTable rows={bankRows} debitLabel="Deposits" creditLabel="Withdrawals" totals={bankTotals} balance={bankBalance} currency={currency} balanceLabel="Bank balance" />
          )}
          {tab === "pnl" && (
            <ProfitLoss revenue={revenue} cogs={cogs} gross={gross} expByCategory={expByCategory} totalExp={totalExp} net={net} currency={currency} />
          )}
          {tab === "vat" && <VatWorkbook />}
          {tab === "orders" && (
            <StandingOrdersView
              orders={orders}
              onEdit={(o) => { setEditOrder(o); setOrderOpen(true); }}
              currency={currency}
              canEdit={canManageOrders}
              canDelete={canDeleteOrders}
            />
          )}
        </div>
      </div>
      )}

      {balancingOpen && (
        <DailyBalancingModal
          onClose={() => setBalancingOpen(false)}
          currency={currency}
          actor={profile ? { id: profile.id, name: profile.name, role: profile.role } : undefined}
        />
      )}

      {orderOpen && (
        <StandingOrderModal order={editOrder} currency={currency} onClose={() => { setOrderOpen(false); setEditOrder(null); }} createdBy={profile?.id || null} />
      )}

      {(canCashbook || canBank) && deposits.length > 0 && (
        <div className="paper-card td-card">
          <div className="td-kicker mb-1">Recent daily banking entries</div>
          <div className="text-[10px] md:text-[11px] text-ink-mute mb-1.5">
            Entries are permanent. Corrections are posted as reconciliations,
            never by editing or deleting the original.
          </div>
          <DepositsList
            deposits={deposits}
            currency={currency}
            canReconcile={canReconcileBanking}
            reconciliations={reconciliations}
            onReconcile={setReconcileDeposit}
          />
        </div>
      )}

      {transferOpen && (
        <ChannelTransferModal onClose={() => setTransferOpen(false)} />
      )}

      {reconcileDeposit && (
        <ReconciliationModal
          deposit={reconcileDeposit}
          reconciliations={reconciliations}
          currency={currency}
          actor={profile ? { id: profile.id, name: profile.name, role: profile.role } : undefined}
          onClose={() => setReconcileDeposit(null)}
        />
      )}
    </div>
  );
}

function LedgerTable({ rows, debitLabel, creditLabel, totals, balance, currency, balanceLabel }: {
  rows: { date: string; ref: string; description: string; subdescription?: string; debit: number; credit: number }[];
  debitLabel: string; creditLabel: string; totals: { debit: number; credit: number };
  balance: number; currency: string; balanceLabel: string;
}) {
  let running = 0;
  return (
    <div>
      <div className="grid grid-cols-3 gap-1.5 md:gap-3 mb-2 md:mb-4">
        <StatCard label={debitLabel} value={formatMoney(totals.debit, currency)} fullValue={formatCurrency(totals.debit, currency)} tone="success" />
        <StatCard label={creditLabel} value={formatMoney(totals.credit, currency)} fullValue={formatCurrency(totals.credit, currency)} tone="danger" />
        <StatCard label={balanceLabel} value={formatMoney(balance, currency)} fullValue={formatCurrency(balance, currency)} tone={balance >= 0 ? "success" : "danger"} />
      </div>
      <div className="overflow-auto max-h-[50vh] scroll-lined border rounded-md">
        <table className="w-full text-[10px] md:text-sm">
          <thead className="bg-paper sticky top-0">
            <tr className="text-left text-[8px] md:text-[10px] uppercase tracking-wide md:tracking-widest text-ink-mute">
              <th className="p-1 pl-2 md:p-2 md:pl-3">Date</th>
              <th className="p-1 md:p-2 hidden md:table-cell">Ref</th>
              <th className="p-1 md:p-2">Description</th>
              <th className="p-1 md:p-2 text-right">{debitLabel}</th>
              <th className="p-1 md:p-2 text-right">{creditLabel}</th>
              <th className="p-1 pr-2 md:p-2 md:pr-3 text-right">Balance</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={6} className="p-6 md:p-8 text-center text-ink-mute">No entries for this period.</td></tr>
            ) : (
              rows.map((r, i) => {
                running += r.debit - r.credit;
                return (
                  <tr key={i} className="border-t hover:bg-paper/40">
                    <td className="px-1 pl-2 md:px-2 md:pl-3 h-[24px] md:h-[30px] text-[9px] md:text-xs whitespace-nowrap">
                      <span className="md:hidden">{r.date.slice(5)}</span>
                      <span className="hidden md:inline">{formatDate(r.date)}</span>
                    </td>
                    <td className="px-1 md:px-2 h-[24px] md:h-[30px] font-mono text-[10px] md:text-xs hidden md:table-cell">{r.ref}</td>
                    <td className="px-1 md:px-2 min-w-0 max-w-[150px] md:max-w-none text-[9px] md:text-xs">
                      <div className="truncate">{r.description}</div>
                      {r.subdescription && (
                        <div className="truncate text-[8px] leading-tight text-ink-mute md:text-[10px]">
                          {r.subdescription}
                        </div>
                      )}
                    </td>
                    <td className="px-1 md:px-2 h-[24px] md:h-[30px] text-right num text-[9px] md:text-xs text-success whitespace-nowrap">{r.debit > 0 ? formatMoney(r.debit, currency) : "—"}</td>
                    <td className="px-1 md:px-2 h-[24px] md:h-[30px] text-right num text-[9px] md:text-xs text-danger whitespace-nowrap">{r.credit > 0 ? formatMoney(r.credit, currency) : "—"}</td>
                    <td className="px-1 pr-2 md:px-2 md:pr-3 h-[24px] md:h-[30px] text-right num text-[9px] md:text-xs font-semibold whitespace-nowrap">{formatMoney(running, currency)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
          <tfoot className="bg-paper/60">
            <tr className="border-t font-semibold">
              <td colSpan={2} className="p-1 pl-2 md:hidden text-[8px] uppercase text-ink-mute">Totals</td>
              <td colSpan={3} className="p-2 pl-3 text-xs uppercase text-ink-mute hidden md:table-cell">Totals</td>
              <td className="p-1 md:p-2 text-right num text-[9px] md:text-xs text-success whitespace-nowrap">{formatMoney(totals.debit, currency)}</td>
              <td className="p-1 md:p-2 text-right num text-[9px] md:text-xs text-danger whitespace-nowrap">{formatMoney(totals.credit, currency)}</td>
              <td className="p-1 pr-2 md:p-2 md:pr-3 text-right num text-[9px] md:text-xs whitespace-nowrap">{formatMoney(balance, currency)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

function MobileChannelCard({ channel, balance, currency, canSeeBalances, canManageNumbers }: {
  channel: PaymentChannel;
  balance: number | null | undefined;
  currency: string;
  canSeeBalances: boolean;
  canManageNumbers: boolean;
}) {
  const update = useUpdateChannelNumbers();
  const merchant = isMerchantMomoChannel(channel.code);
  const label = mobileMoneyLabel(channel);
  const primarySaved = merchant
    ? channel.merchantCode || channel.momoNumber || ""
    : channel.phoneNumber || channel.momoNumber || "";
  const [primary, setPrimary] = useState(primarySaved);
  const [registeredName, setRegisteredName] = useState(channel.registeredName || "");
  // Identifiers are read-only until Edit is pressed; the inputs and the
  // Save/Cancel actions exist only inside that edit mode and collapse
  // away again on save or cancel, so a saved card never keeps its form.
  const [editing, setEditing] = useState(false);
  const dirty =
    primary !== primarySaved ||
    registeredName !== (channel.registeredName || "");

  const startEdit = () => {
    setPrimary(primarySaved);
    setRegisteredName(channel.registeredName || "");
    setEditing(true);
  };
  const cancelEdit = () => {
    setPrimary(primarySaved);
    setRegisteredName(channel.registeredName || "");
    setEditing(false);
  };

  const save = async () => {
    try {
      await update.mutateAsync(
        merchant
          ? { id: channel.id, merchantCode: primary, registeredName }
          : { id: channel.id, phoneNumber: primary, registeredName },
      );
      toast.success(`Saved ${label} identifiers`);
      setEditing(false);
    } catch (err) {
      // Stay in edit mode with the typed values intact so nothing is lost.
      toast.error(toErrorMessage(err, "Channel identifiers could not be saved."));
    }
  };

  const primaryMissing = editing ? !primary : !primarySaved;
  const registeredMissing = editing ? !registeredName : !channel.registeredName;

  return (
    <div className="paper-card p-3 md:p-4">
      <div className="flex items-center gap-2 md:gap-2.5">
        <div className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-cyan-reg/12 text-cyan-reg md:h-9 md:w-9">
          <Smartphone className="h-4 w-4 md:h-5 md:w-5" />
        </div>
        <div className="min-w-0">
          <div className="truncate text-[13px] font-bold leading-tight md:text-sm" title={label}>{label}</div>
        </div>
        {canManageNumbers && !editing && (
          <button
            type="button"
            className="tap-target ml-auto grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-line text-ink-soft transition hover:border-brand hover:text-brand focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
            onClick={startEdit}
            aria-label={`Edit ${label} identifiers`}
            title={`Edit ${label} identifiers`}
          >
            <Pencil className="h-4 w-4" />
          </button>
        )}
      </div>
      <div className="mt-2.5 space-y-1 text-xs text-ink-soft">
        <div className="flex items-baseline justify-between gap-2">
          <span className="shrink-0 text-[11px] text-ink-mute">{merchant ? "Merchant Code" : "Mobile Number"}</span>
          <span className={`num min-w-0 truncate text-right ${primaryMissing ? "font-normal text-ink-mute" : "font-semibold"}`} title={editing ? primary || undefined : primarySaved || undefined}>{editing ? (primary || "—") : (primarySaved || "Not recorded")}</span>
        </div>
        <div className="flex items-baseline justify-between gap-2">
          <span className="shrink-0 text-[11px] text-ink-mute">Registered Names</span>
          <span className={`min-w-0 truncate text-right ${registeredMissing ? "font-normal text-ink-mute" : "font-semibold"}`} title={editing ? registeredName || undefined : channel.registeredName || undefined}>{editing ? (registeredName || "—") : (channel.registeredName || "Not recorded")}</span>
        </div>
        {canSeeBalances && channel.openingBalance > 0 && (
          <div className="flex justify-between gap-2">
            <span className="text-ink-mute">Opening balance</span>
            <span className="num">{formatCurrency(channel.openingBalance, currency)}</span>
          </div>
        )}
      </div>
      <div className="mt-2.5 flex flex-col items-start gap-1 border-t border-line/70 pt-2.5 sm:flex-row sm:items-center sm:justify-between md:flex-col md:items-start lg:flex-row lg:items-center lg:justify-between">
        <div className="shrink-0 text-[9px] font-semibold uppercase tracking-[0.14em] text-ink-mute">Available balance</div>
        {canSeeBalances && balance != null ? (
          <div className={`num min-w-0 truncate text-lg font-bold leading-none lg:text-xl ${balance < 0 ? "text-danger" : ""}`} title={formatCurrency(balance, currency)}>{formatCurrency(balance, currency)}</div>
        ) : canSeeBalances ? (
          <div className="text-sm leading-none text-ink-mute">—</div>
        ) : (
          <div className="text-[11px] leading-tight text-ink-mute sm:text-right md:text-left lg:text-right">Hidden — not cleared to view balances</div>
        )}
      </div>
      {canManageNumbers && editing && (
        <div className="mt-3 grid gap-2 border-t border-line/70 pt-3">
          <label className="label">
            {merchant ? "Merchant Code" : "Mobile Number"}
            <input autoFocus className="input mt-1" inputMode="tel" value={primary} onChange={(e) => setPrimary(e.target.value)} placeholder={merchant ? "Merchant code" : "+256 7XX XXX XXX"} aria-label={`${label} ${merchant ? "merchant code" : "mobile number"}`} />
          </label>
          <label className="label">
            Registered Names
            <input className="input mt-1" value={registeredName} onChange={(e) => setRegisteredName(e.target.value)} placeholder="Registered name(s)" aria-label={`${label} registered names`} />
          </label>
          <div className="flex gap-2">
            <button type="button" className="btn btn-outline btn-sm h-11 flex-1 sm:h-10 sm:flex-none" disabled={update.isPending} onClick={cancelEdit}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary btn-sm h-11 flex-1 sm:h-10 sm:flex-none" disabled={!dirty || update.isPending} onClick={() => void save()}>
              {update.isPending ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function MobileMoneyView({ channels, balances, rows, totals, balance, currency, canSeeBalances, canManageNumbers }: {
  channels: PaymentChannel[];
  balances: { id: string; balance: number | null }[];
  rows: { date: string; ref: string; description: string; debit: number; credit: number }[];
  totals: { debit: number; credit: number };
  balance: number;
  currency: string;
  canSeeBalances: boolean;
  canManageNumbers: boolean;
}) {
  const balanceById = new Map(balances.map((channel) => [channel.id, channel.balance]));
  const totalBalance =
    canSeeBalances &&
    channels.length > 0 &&
    channels.every((channel) => balanceById.get(channel.id) != null)
      ? channels.reduce((sum, channel) => sum + (balanceById.get(channel.id) ?? 0), 0)
      : null;
  return (
    <div className="space-y-3 md:space-y-4">
      {totalBalance != null && (
        <div className="paper-card flex items-center justify-between gap-3 px-3 py-2.5 md:px-4">
          <span className="min-w-0 truncate text-[9px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
            Total available · Mobile Money
          </span>
          <span className={`num shrink-0 text-base font-bold leading-none md:text-lg ${totalBalance < 0 ? "text-danger" : ""}`}>
            {formatCurrency(totalBalance, currency)}
          </span>
        </div>
      )}
      {channels.length === 0 ? (
        <div className="rounded-xl border border-warning/30 bg-warning/5 p-3 text-xs text-ink-soft">
          No mobile-money channels exist for this business yet. They are created automatically
          when a purchase order is received, or seeded by the mobile-money migration.
        </div>
      ) : (
        <div className="grid gap-2 md:grid-cols-3 md:gap-3">
          {channels.map((channel) => (
            <MobileChannelCard
              key={channel.id}
              channel={channel}
              balance={balanceById.get(channel.id) ?? null}
              currency={currency}
              canSeeBalances={canSeeBalances}
              canManageNumbers={canManageNumbers}
            />
          ))}
        </div>
      )}
      <LedgerTable rows={rows} debitLabel="MoMo in" creditLabel="MoMo out" totals={totals} balance={balance} currency={currency} balanceLabel="Mobile money (period)" />
    </div>
  );
}

function ProfitLoss({ revenue, cogs, gross, expByCategory, totalExp, net, currency }: {
  revenue: number; cogs: number; gross: number; expByCategory: [string, number][]; totalExp: number; net: number; currency: string;
}) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-2 md:gap-4">
      <div className="md:col-span-2 border rounded-md overflow-hidden">
        <table className="w-full text-[10px] md:text-sm">
          <tbody>
            <PLRow label="Revenue" value={revenue} currency={currency} strong />
            <PLRow label="− Cost of goods sold" value={-cogs} currency={currency} indent />
            <PLRow label="Gross profit" value={gross} currency={currency} strong divider />
            {expByCategory.map(([cat, amt]) => (
              <PLRow key={cat} label={`− ${cat}`} value={-amt} currency={currency} indent />
            ))}
            <PLRow label="Total operating expenses" value={-totalExp} currency={currency} strong divider />
            <tr className="border-t bg-magenta-reg/5">
              <td className="p-2 md:p-3 font-bold uppercase tracking-wide md:tracking-widest text-[9px] md:text-sm">Net profit / (loss)</td>
              <td className={cn("p-2 md:p-3 text-right num font-bold text-sm md:text-lg whitespace-nowrap", net >= 0 ? "text-success" : "text-danger")}>{formatMoney(net, currency)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-1 gap-1.5 md:gap-2">
        <StatCard label="Revenue" value={formatMoney(revenue, currency)} tone="success" />
        <StatCard label="COGS" value={formatMoney(cogs, currency)} />
        <StatCard label="Gross margin" value={revenue > 0 ? `${((gross / revenue) * 100).toFixed(1)}%` : "—"} />
        <StatCard label="Operating exp" value={formatMoney(totalExp, currency)} tone="danger" />
        <StatCard label="Net result" value={formatMoney(net, currency)} tone={net >= 0 ? "success" : "danger"} />
      </div>
    </div>
  );
}

function PLRow({ label, value, currency, strong, indent, divider }: { label: string; value: number; currency: string; strong?: boolean; indent?: boolean; divider?: boolean; }) {
  return (
    <tr className={cn(divider && "border-t")}>
      <td className={cn("p-1.5 md:p-2", strong && "font-semibold", indent && "pl-4 md:pl-6 text-ink-mute")}>{label}</td>
      <td className={cn("p-1.5 md:p-2 text-right num whitespace-nowrap", strong && "font-bold", value < 0 && !indent && "text-danger")}>{formatMoney(value, currency)}</td>
    </tr>
  );
}

function StandingOrdersView({ orders, onEdit, currency, canEdit, canDelete }: {
  orders: StandingOrder[]; onEdit: (o: StandingOrder) => void; currency: string;
  canEdit: boolean; canDelete: boolean;
}) {
  const del = useDeleteStandingOrder();
  const upsert = useUpsertStandingOrder();
  const grouped = { standing: orders.filter((o) => o.kind === "standing"), loan: orders.filter((o) => o.kind === "loan") };
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-2 md:gap-4">
      {(["standing", "loan"] as StandingOrderKind[]).map((kind) => (
        <div key={kind} className="border rounded-md overflow-hidden">
          <div className="td-card bg-paper border-b">
            <div className="td-kicker">{kind === "loan" ? "Loans" : "Standing orders"}</div>
          </div>
          {grouped[kind].length === 0 ? (
            <div className="p-4 md:p-6 td-body text-ink-mute text-center">No {kind === "loan" ? "loans" : "standing orders"} yet.</div>
          ) : (
            <div className="divide-y">
              {grouped[kind].map((o) => (
                <div key={o.id} className="p-2 md:p-3 flex items-start gap-2 md:gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold td-body truncate">{o.name}</div>
                    <div className="td-hint truncate">{o.payee} · {o.frequency} · next {o.nextRunDate || "—"}</div>
                    {kind === "loan" && o.loanBalance != null && (
                      <div className="td-body text-magenta-reg mt-0.5 truncate">
                        Balance: {formatMoney(o.loanBalance, o.currency || currency)}
                        {o.loanRate ? ` · ${o.loanRate}% APR` : ""}
                      </div>
                    )}
                  </div>
                  <div className="text-right shrink-0">
                    <div className="num font-bold td-body whitespace-nowrap">{formatMoney(o.amount, o.currency || currency)}</div>
                    <div className="flex gap-1 mt-1 justify-end">
                      {canEdit && (
                        <>
                          <button onClick={() => upsert.mutate({ ...o, active: !o.active })} className={cn("chip text-[8px] md:text-[10px] uppercase border px-1 md:px-1.5", o.active ? "bg-success/10 text-success border-success/30" : "bg-ink/5 text-ink-mute border-line")}>
                            {o.active ? "Active" : "Paused"}
                          </button>
                          <button onClick={() => onEdit(o)} className="btn btn-ghost h-5 w-5 md:h-6 md:w-6 p-0" title="Edit"><Wallet className="w-2.5 h-2.5 md:w-3 md:h-3" /></button>
                        </>
                      )}
                      {canDelete && (
                        <button onClick={() => confirm(`Delete "${o.name}"?`) && del.mutate(o.id, { onSuccess: () => toast.success("Deleted") })} className="btn btn-ghost h-5 w-5 md:h-6 md:w-6 p-0 text-danger" title="Delete">
                          <Trash2 className="w-2.5 h-2.5 md:w-3 md:h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function DepositsList({ deposits, currency, canReconcile, reconciliations, onReconcile }: {
  deposits: BankDeposit[]; currency: string;
  canReconcile: boolean;
  reconciliations: import("@/types").BankingReconciliation[];
  onReconcile: (d: BankDeposit) => void;
}) {
  return (
    <div className="divide-y">
      {deposits.map((d) => {
        const compensating = isReconciliationEntry(d);
        const latest = compensating ? null : latestReconciliationFor(reconciliations, d.id);
        const effective = latest ? effectiveBankingValues(d, reconciliations) : null;
        return (
          <div key={d.id} className="py-1.5 md:py-2 flex items-center justify-between td-body gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-semibold truncate">{d.bankName || "Bank"} · {d.reference || "no ref"}</span>
                {d.fromSource === "reconciliation_reversal" && (
                  <span className="chip shrink-0 border border-danger/30 bg-danger/10 px-1.5 py-0 text-[8px] text-danger md:text-[9px]">Reversal</span>
                )}
                {d.fromSource === "reconciliation" && (
                  <span className="chip shrink-0 border border-cyan-reg/30 bg-cyan-reg/10 px-1.5 py-0 text-[8px] text-cyan-reg md:text-[9px]">Corrected</span>
                )}
                {latest && (
                  <span className="chip shrink-0 border border-warning/30 bg-warning/10 px-1.5 py-0 text-[8px] text-warning-ink md:text-[9px]">Reconciled</span>
                )}
              </div>
              <div className="td-hint truncate">
                {formatDate(d.depositedAt)} · {d.createdByName || "—"}
                {effective && (
                  <span className="num">
                    {" "}· effective {formatMoney(effective.amount, currency)} · {formatDate(effective.depositedAt)}
                    {effective.bankName ? ` · ${effective.bankName}` : ""}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-1 md:gap-2 shrink-0">
              <span className={cn("num font-semibold whitespace-nowrap", d.amount < 0 && "text-danger")}>{formatMoney(d.amount, currency)}</span>
              {canReconcile && !compensating && (
                <button
                  onClick={() => onReconcile(d)}
                  className="btn btn-ghost h-10 w-10 min-h-10 min-w-10 md:h-8 md:w-8 md:min-h-8 md:min-w-8 p-0 tap-target"
                  aria-label={`Reconcile banking entry ${d.bankName || "bank"} ${formatMoney(d.amount, currency)}`}
                  title="Reconcile (post a correction)"
                >
                  <ArrowRightLeft className="w-3.5 h-3.5 md:w-4 md:h-4" />
                </button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Post a reconciliation correction for one banking entry.
 *
 * The original entry is never edited or deleted. Submitting posts a
 * compensating reversal + corrected entry dated today (through the
 * permission-checked RPC) and leaves a permanent audit row linking
 * them. Only accounts holding `finance.bank.reconcile` see the entry
 * point; the database enforces the same rule.
 */
function ReconciliationModal({ deposit, reconciliations, currency, actor, onClose }: {
  deposit: BankDeposit;
  reconciliations: import("@/types").BankingReconciliation[];
  currency: string;
  actor?: { id: string; name: string; role?: string };
  onClose: () => void;
}) {
  const postingDate = todayISO();
  const effective = effectiveBankingValues(deposit, reconciliations);
  const latest = latestReconciliationFor(reconciliations, deposit.id);
  const post = usePostBankingReconciliation();
  const panelRef = useDialogA11y<HTMLDivElement>(onClose);
  const [amount, setAmount] = useState(effective.amount);
  const [correctedDate, setCorrectedDate] = useState(effective.depositedAt);
  const [bankName, setBankName] = useState(effective.bankName || "");
  const [reference, setReference] = useState(effective.reference || "");
  const [notes, setNotes] = useState(effective.notes || "");
  const [reason, setReason] = useState("");
  const [evidenceReference, setEvidenceReference] = useState("");
  // One operation id per dialog session: retrying after a network hiccup
  // returns the existing posting instead of doubling the correction.
  const [operationId] = useState(() =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const reasonText = reason.trim();
    if (!reasonText) return toast.error("A reconciliation reason is required");
    if (!Number.isFinite(amount) || amount < 0) {
      return toast.error("Corrected amount must be zero or more");
    }
    if (!correctedDate) return toast.error("Corrected banking date is required");
    if (correctedDate > postingDate) {
      return toast.error("Corrected banking date cannot be in the future");
    }
    const after = {
      amount,
      depositedAt: correctedDate,
      bankName: bankName.trim() || null,
      reference: reference.trim() || null,
      notes: notes.trim() || null,
    };
    if (!bankingValuesChanged(effective, after)) {
      return toast.error("No change to reconcile — adjust a value first");
    }
    try {
      const result = await post.mutateAsync({
        originalDepositId: deposit.id,
        correctedAmount: amount,
        correctedDepositedAt: correctedDate,
        correctedBankName: after.bankName,
        correctedReference: after.reference,
        correctedNotes: after.notes,
        postingDate,
        reason: reasonText,
        evidenceReference: evidenceReference.trim() || null,
        operationId,
        actor,
      });
      toast.success(
        result.duplicate
          ? "This reconciliation was already posted — no duplicate created"
          : `Reconciliation posted · delta ${formatCurrency(result.amountDelta ?? amount - effective.amount, currency)}`,
      );
      onClose();
    } catch (err) {
      toast.error(toErrorMessage(err, "Reconciliation could not be posted"));
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-4 animate-fade-in">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="banking-reconciliation-title"
        tabIndex={-1}
        className="paper-card w-full max-w-md overflow-hidden max-h-[95dvh] flex flex-col"
      >
        <div className="p-2.5 md:p-4 border-b flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="td-kicker">Bank statement · reconciliation</div>
            <h2 id="banking-reconciliation-title" className="td-title truncate">Reconcile banking entry</h2>
          </div>
          <button aria-label="Close" title="Close" onClick={onClose} className="btn btn-outline btn-sm h-10 w-10 min-h-10 min-w-10 md:h-9 md:w-9 p-0 shrink-0 tap-target">
            <X className="w-4 h-4" />
          </button>
        </div>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
          <div className="p-2.5 md:p-4 space-y-2 md:space-y-3 overflow-auto scroll-lined">
            <div className="rounded-md border border-line/60 bg-paper/60 px-2.5 py-2 md:px-3">
              <div className="text-[9px] md:text-[10px] font-semibold uppercase tracking-[0.12em] text-ink-mute">
                Original entry — permanent
              </div>
              <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[11px] md:text-xs">
                <span className="num font-bold">{formatMoney(deposit.amount, currency)}</span>
                <span>{formatDate(deposit.depositedAt)}</span>
                <span className="text-ink-mute truncate">{deposit.bankName || "Bank"}{deposit.reference ? ` · ${deposit.reference}` : ""}</span>
              </div>
              <div className="mt-0.5 text-[10px] md:text-[11px] text-ink-mute">
                Recorded {formatDateTime(deposit.createdAt)}{deposit.createdByName ? ` · ${deposit.createdByName}` : ""}
                {latest && (
                  <>
                    {" "}· currently effective{" "}
                    <span className="num font-semibold text-ink">{formatMoney(effective.amount, currency)}</span>
                    {" · "}{formatDate(effective.depositedAt)}
                  </>
                )}
              </div>
              <div className="mt-1 text-[10px] md:text-[11px] leading-relaxed text-ink-mute">
                This entry cannot be edited or deleted. Posting below adds
                compensating entries dated {formatDate(postingDate)} and keeps
                the original exactly as recorded.
              </div>
            </div>

            <div className="td-kicker">Corrected values</div>
            <div className="grid grid-cols-2 gap-2 md:gap-3">
              <div>
                <label htmlFor="fs-reconcile-amount" className="td-label">Corrected amount ({currency})</label>
                <AmountInput
                  id="fs-reconcile-amount"
                  min={0}
                  step="0.01"
                  value={amount || ""}
                  onChange={(v) => setAmount(v || 0)}
                  placeholder="0"
                  className="input input-sm mt-1 num text-right"
                  ariaLabel="Corrected deposit amount"
                />
              </div>
              <div>
                <label htmlFor="fs-reconcile-date" className="td-label">Corrected banking date</label>
                <GlassDatePicker
                  id="fs-reconcile-date"
                  value={correctedDate}
                  onChange={setCorrectedDate}
                  ariaLabel="Corrected banking date"
                  className="input input-sm select-glass mt-1"
                />
              </div>
              <div className="col-span-2">
                <label htmlFor="fs-reconcile-bank" className="td-label">Bank / Account</label>
                <input
                  id="fs-reconcile-bank"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                  className="input input-sm mt-1"
                />
              </div>
              <div className="col-span-2">
                <label htmlFor="fs-reconcile-ref" className="td-label">Reference / Slip #</label>
                <input
                  id="fs-reconcile-ref"
                  value={reference}
                  onChange={(e) => setReference(e.target.value)}
                  className="input input-sm mt-1 num"
                />
              </div>
              <div>
                <span className="td-label">Posting date</span>
                <div className="input input-sm mt-1 num flex items-center pointer-events-none truncate">
                  {formatDate(postingDate)}
                </div>
              </div>
              <div>
                <label htmlFor="fs-reconcile-evidence" className="td-label">Evidence ref (optional)</label>
                <input
                  id="fs-reconcile-evidence"
                  value={evidenceReference}
                  onChange={(e) => setEvidenceReference(e.target.value)}
                  className="input input-sm mt-1 num"
                  placeholder="Bank slip / statement line"
                />
              </div>
              <div className="col-span-2">
                <label htmlFor="fs-reconcile-notes" className="td-label">Corrected notes</label>
                <textarea
                  id="fs-reconcile-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="input input-sm mt-1 min-h-10 md:min-h-12"
                />
              </div>
              <div className="col-span-2">
                <label htmlFor="fs-reconcile-reason" className="td-label">Reason for correction (required)</label>
                <textarea
                  id="fs-reconcile-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  className="input input-sm mt-1 min-h-12 md:min-h-16"
                  placeholder="e.g. Bank slip total differs from the amount keyed at banking"
                />
                <div className="td-hint mt-1">
                  The reason is permanent and auditable. The correction is
                  dated today; it does not rewrite the banked day.
                </div>
              </div>
            </div>
          </div>
          <div className="flex shrink-0 justify-end gap-1.5 md:gap-2 border-t p-2.5 md:p-3">
            <button type="button" onClick={onClose} className="btn btn-outline btn-sm min-h-11 md:min-h-9">Cancel</button>
            <button type="submit" disabled={post.isPending} className="btn btn-primary btn-sm min-h-11 md:min-h-9">
              {post.isPending ? "Posting..." : "Post reconciliation"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/* Daily Balancing & Banking
 *
 * Full audit trail: Balance b/f → Current Day Transactions → Balance c/d.
 *
 *   • Balance b/f is READ-ONLY: derived once from the full cash
 *     ledger via `useLiveOpeningBalance`, then FROZEN for the modal
 *     session. It is the sum of every net cash movement strictly
 *     BEFORE today (cash payments, cash expenses, drawings and bank
 *     deposits). No stored snapshot is read, and no mid-session
 *     refetch can move it — so late settlements, back-dated entries
 *     and repeated balancing cannot make it fluctuate while balancing.
 *
 *   • Total Sales = today's cash received (sale_payments cash rows,
 *     plus legacy cash/partial sales that have no payment row).
 *     Previous-day carry-forward is NOT counted as today's sales.
 *
 *   • Drawings is READ-ONLY — sourced live from the Drawings ledger
 *     (Expenses > Drawings tab).
 *
 *   • Calculated Balance c/d is READ-ONLY, live-computed leftover cash:
 *         c/d = (b/f + Cash Sales − Cash Expenses − Drawings) − banked
 *     It is ALWAYS the sole source of the next business day's b/f.
 *
 *   • Physical Cash Count and Variance are OPTIONAL and stored
 *     SEPARATELY from the calculated figures. A till discrepancy
 *     therefore never contaminates the accounting chain.
 *
 *   • Banking is a Till → Bank transfer only. Recording a deposit
 *     credits the Cashbook and debits the Bank Statement in a single
 *     idempotent bank_deposits row — never as a sale, income or
 *     expense, and never as two independent movements that could
 *     diverge. Balancing deposits are ALWAYS dated today: a back-dated
 *     deposit would retroactively move today's b/f source, so date
 *     corrections belong in the bank-entry editor, not in this modal.
 *
 *   • Same-day re-balancing is supported: the deposit form resets
 *     after each save while the summary refreshes from the live
 *     ledger, so late transactions can be re-banked without waiting
 *     for a new business day.
 */
function DailyBalancingModal({ onClose, currency, actor }: {
  onClose: () => void; currency: string;
  actor?: { id: string; name: string; role?: string };
}) {
  const today = todayISO();
  const qc = useQueryClient();
  const create = useCreateBankDeposit();
  const persistBalancing = useUpsertDailyBalancing();
  const { data: existingSnapshot } = useDailyBalancing(today);
  const recordRevision = useRecordDailyBalancingRevision();
  const {
    data: liveLedger,
    isLoading: bfLoading,
    isError: bfError,
    error: bfErrorDetail,
    refetch: refetchBf,
  } = useLiveOpeningBalance(today);
  const { data: mruBank } = useMostRecentBankAccount();
  const { data: todayDeposits = [] } = useBankDeposits(today, today);

  // Balance b/f — FROZEN at the first successful ledger load for this
  // modal session. The live figure is the sum of every net cash movement
  // strictly BEFORE today, so intraday sales and same-day banking can
  // never move it — but refetch timing / back-dated writes landing
  // mid-session made the on-screen number jump. Freezing keeps the
  // b/f → c/d chain the user balances against perfectly stable while
  // the modal is open. (Next open re-derives from the live ledger.)
  const [frozenBf, setFrozenBf] = useState<number | null>(null);
  useEffect(() => {
    if (frozenBf === null && !bfLoading && liveLedger) {
      setFrozenBf(liveLedger.openingBalance);
    }
  }, [liveLedger, bfLoading, frozenBf]);
  const bfReady = frozenBf !== null;
  const openingBalance = frozenBf ?? 0;

  // Today's flow stays LIVE so transactions rung up after banking are
  // immediately bankable in the same session.
  const dayFlow = liveLedger?.day ?? EMPTY_DAY_FLOW;
  const cashSales = dayFlow.cashSales;
  const cashExpenses = dayFlow.cashExpenses;
  const purchases = dayFlow.purchases;
  const drawings = dayFlow.drawings;

  // Session-aware "already banked": the live ledger refetch lags a
  // just-completed deposit, so track this session's deposits locally.
  // `baseBanked` is the ledger figure at first load; the effective value
  // is base + session (floored by the live figure so deposits made on
  // another device while this modal is open are never lost). Without
  // this, two quick same-day bankings used a stale already-banked value —
  // allowing over-banking past the real till and persisting an
  // under-counted deposit_amount snapshot.
  const [sessionBanked, setSessionBanked] = useState(0);
  const baseBankedRef = useRef<number | null>(null);
  useEffect(() => {
    if (baseBankedRef.current === null && !bfLoading && liveLedger) {
      baseBankedRef.current = liveLedger.day.banked;
    }
  }, [liveLedger, bfLoading]);
  const liveBanked = dayFlow.banked;
  const baseBanked = baseBankedRef.current ?? liveBanked;
  // Already-banked accounting is session-aware (see effectiveBankedToday):
  // the live ledger refetch lags a just-completed deposit, so the modal
  // base + session value is used, floored by the live figure.
  const alreadyBankedToday = effectiveBankedToday(
    liveBanked,
    baseBanked,
    sessionBanked
  );

  const netCashFlow = openingBalance + cashSales - cashExpenses - purchases - drawings;
  const currentTillCash = netCashFlow - alreadyBankedToday;

  // Only editable inputs — the new deposit being captured now.
  // Balancing deposits are ALWAYS recorded for today: a back-dated
  // deposit would retroactively shrink today's (frozen) b/f source and
  // reintroduce the fluctuation this modal exists to eliminate.
  // Date corrections belong in the bank-entry editor, not here.
  const [depositAmount, setDepositAmount] = useState(0);
  const [bankName, setBankName] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  // Physical cash counted in the till — stored SEPARATELY from the
  // Calculated c/d. Blank = not counted (audit-safe default).
  const [physicalCashCount, setPhysicalCashCount] = useState<string>("");

  // Most-recently-used Bank/Account auto-select. Fires once when the
  // MRU query first resolves so the user isn't overridden if they type.
  // Fresh deposits invalidate the MRU cache so a newly-added account
  // becomes the default the next time the modal opens.
  const mruAppliedRef = useRef(false);
  useEffect(() => {
    if (!mruAppliedRef.current && mruBank) {
      setBankName(mruBank);
      mruAppliedRef.current = true;
    }
  }, [mruBank]);

  // Calculated Balance c/d — leftover cash AFTER this new deposit is
  // banked. This is the SOLE authoritative source of the next business
  // day's b/f (per the accounting requirement:
  //   "Next Day B/F = Previous Day Final C/D").
  // Balancing deposits are always dated today (see above), so every
  // deposit in this modal reduces today's till exactly once.
  const closingBalance = currentTillCash - depositAmount;

  // Physical count + Variance stay separate from Calculated c/d.
  const physical =
    physicalCashCount.trim() === "" ? null : Number(physicalCashCount);
  const variance =
    physical !== null && Number.isFinite(physical)
      ? physical - closingBalance
      : null;

  // Green success ribbon shown after each Complete Balancing
  const [lastCompleted, setLastCompleted] = useState<{
    cd: number; at: string; banked: number;
  } | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bfReady) return toast.error("Still loading today's figures — try again in a moment");
    if (depositAmount < 0) return toast.error("Amount cannot be negative");
    if (depositAmount > currentTillCash + 0.01) {
      return toast.error(
        `Cannot deposit more than current till (${formatCurrency(currentTillCash, currency)})`
      );
    }
    // Only the writes belong in this block. The balancing snapshot is the
    // last write, so anything thrown here means the day was NOT recorded
    // (a deposit may already exist — its id is in the message path below).
    let depositId: string | null = null;
    try {
      if (depositAmount > 0) {
        const deposit = await create.mutateAsync({
          amount: depositAmount,
          bankName: bankName || null,
          reference: reference || null,
          notes:
            notes ||
            `Daily balancing · b/f ${formatCurrency(openingBalance, currency)} · Drawings ${formatCurrency(drawings, currency)}`,
          depositedAt: today,
          actor,
        });
        depositId = deposit.id;
        // Account for this deposit immediately so a second same-day
        // banking in this session validates against the true till even
        // before the ledger refetch lands.
        setSessionBanked((s) => s + depositAmount);
      }

      // The snapshot's opening_balance is the FROZEN b/f, and the deposit
      // total is cumulative for the day. The snapshot row itself is
      // immutable once created: the first balancing of the day creates it,
      // and a later same-day run appends a revision with the updated
      // cumulative figures instead of rewriting it. Physical count and
      // variance are stored SEPARATELY — they never affect the calculated
      // b/f → c/d chain.
      const totalBanked = alreadyBankedToday + depositAmount;
      const figures = {
        balanceDate: today,
        openingBalance,
        cashSales,
        // The stored snapshot keeps ONE total outflow figure (operating
        // expenses + purchases), exactly as before this split: the sheet
        // names them separately on screen, but the audit row stays
        // comparable with earlier snapshots and identical re-saves still
        // pass the banked-period lock.
        cashExpenses: cashExpenses + purchases,
        drawings,
        netCashFlow,
        depositAmount: totalBanked,
        closingBalance,
        physicalCashCount: physical,
        variance,
        bankDepositId: depositId,
        notes: notes || null,
        actor,
      };
      if (existingSnapshot) {
        await recordRevision.mutateAsync(figures);
      } else {
        await persistBalancing.mutateAsync(figures);
      }
    } catch (err) {
      toast.error(
        depositId
          ? `Deposit banked, but the balancing snapshot was not saved · ${toErrorMessage(
              err,
              "Unknown error"
            )}`
          : toErrorMessage(err, "Balancing could not be recorded")
      );
      return;
    }

    // From here the day IS recorded. Converging the live ledger and the
    // deposit list is a display refresh — a slow or failed refetch must
    // never be reported as a failed save, which is exactly the false
    // error this flow used to show after a successful upsert.
    try {
      await Promise.all([
        qc.refetchQueries({ queryKey: ["live_opening_balance"] }),
        qc.refetchQueries({ queryKey: ["bank_deposits"] }),
      ]);
    } catch {
      /* the snapshot is committed; keep showing the saved figures */
    }

    toast.success(
      `Balancing recorded · Balance c/d ${formatCurrency(closingBalance, currency)}`
    );

    setLastCompleted({
      cd: closingBalance,
      at: new Date().toISOString(),
      banked: depositAmount,
    });

    // Reset ONLY the deposit form fields so intraday re-balancing works
    // seamlessly. `bankName` is preserved for the session because it is
    // already the MRU choice — the user shouldn't have to re-pick it
    // for a second same-day deposit. Physical count is reset because
    // each count is a snapshot-in-time.
    setDepositAmount(0);
    setReference("");
    setNotes("");
    setPhysicalCashCount("");
  };

  const saving = create.isPending || persistBalancing.isPending || recordRevision.isPending;

  return (
    <div className="balancing-sheet fixed inset-0 z-50 bg-ink/50 flex items-end md:items-center justify-center p-0 md:p-4 animate-fade-in">
      <div className="balancing-card paper-card w-full max-w-2xl overflow-hidden max-h-[95dvh] flex flex-col">
        <div className="p-2.5 md:p-4 border-b flex items-center justify-between gap-2 shrink-0">
          <div className="min-w-0">
            <div className="td-kicker truncate">
              End-of-day cashout · {formatDate(today)}
            </div>
            <h2 className="td-title">Daily Balancing &amp; Banking</h2>
          </div>
          <button aria-label="Close" title="Close" onClick={onClose} className="btn btn-outline btn-sm h-7 w-7 md:h-9 md:w-9 p-0 shrink-0 tap-target">
            <X className="w-3.5 h-3.5 md:w-4 md:h-4" />
          </button>
        </div>

        <form onSubmit={submit} className="overflow-auto scroll-lined p-2 md:p-3 space-y-1.5 md:space-y-2.5">
          {lastCompleted && (
            <div className="paper-card td-card !p-2 md:!p-3 bg-success/10 border border-success/30 flex items-start gap-2 md:gap-3">
              <CheckCircle2 className="w-5 h-5 text-success shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <div className="td-body font-semibold text-success">Balancing recorded</div>
                <div className="text-[9px] md:text-[10px] text-ink-soft mt-0.5">
                  {formatDateTime(lastCompleted.at)}
                  {lastCompleted.banked > 0 && ` · banked ${formatCurrency(lastCompleted.banked, currency)}`}
                  {" · new Balance c/d "}
                  <span className="font-semibold text-ink">
                    {formatCurrency(lastCompleted.cd, currency)}
                  </span>
                </div>
                <div className="td-hint mt-1 hidden md:block">
                  If more transactions come in you can bank again below —
                  the summary refreshes automatically. No need to wait for
                  a new day.
                </div>
              </div>
            </div>
          )}

          {bfError && !liveLedger && (
            <div className="paper-card !p-3 border-danger/40 bg-danger/5 flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1 text-xs text-danger">
                Live cash ledger could not be loaded:{" "}
                {toErrorMessage(bfErrorDetail, "unknown error")}. The figures
                below are not reliable until it loads.
              </div>
              <button
                type="button"
                className="btn btn-outline btn-sm h-9 shrink-0"
                onClick={() => void refetchBf()}
              >
                Retry
              </button>
            </div>
          )}

          {/* Cash Flow Summary — ALL rows read-only, auto-derived */}
          <div className="paper-card td-card !p-2 md:!p-3">
            <div className="td-flow-kicker mb-1.5 md:mb-2.5 flex items-center gap-1.5 md:gap-2">
              <Banknote className="w-3.5 h-3.5 md:w-4 md:h-4" /> Cash Flow Summary
            </div>
            <div className="space-y-0.5 md:space-y-1">
              <ReadOnlyFlowRow
                label={`Balance b/f${bfError && !liveLedger ? " (unavailable)" : !bfReady ? " (loading…)" : " (frozen for this session)"}`}
                value={openingBalance}
                loading={!bfReady && !bfError}
                currency={currency}
              />
              <ReadOnlyFlowRow
                label="+ Cash Sales (today)"
                value={cashSales}
                currency={currency}
                positive
              />
              <ReadOnlyFlowRow
                label="− Cash Expenses (today)"
                value={cashExpenses}
                currency={currency}
                negative
              />
              <ReadOnlyFlowRow
                label="− Purchases (supplier payments)"
                value={purchases}
                currency={currency}
                negative
              />
              <ReadOnlyFlowRow
                label="− Drawings (auto ← ledger)"
                value={drawings}
                currency={currency}
                negative
              />
              <div className="border-t pt-1 mt-1">
                <ReadOnlyFlowRow
                  label="= Net Cash Flow"
                  value={netCashFlow}
                  currency={currency}
                  bold
                />
              </div>
              {alreadyBankedToday > 0 && (
                <>
                  <ReadOnlyFlowRow
                    label="− Already Banked Today"
                    value={alreadyBankedToday}
                    currency={currency}
                    negative
                  />
                  <div className="border-t pt-1 mt-1">
                    <ReadOnlyFlowRow
                      label="= Current cash in till"
                      value={currentTillCash}
                      currency={currency}
                      bold
                    />
                  </div>
                </>
              )}
            </div>
            <div className="td-flow-hint mt-2 md:mt-3 pt-1.5 md:pt-2 border-t hidden md:flex items-start gap-1.5">
              <Info className="w-3 h-3 shrink-0 mt-0.5" />
              <span>
                Balance b/f is LIVE-DERIVED from the full cash ledger
                (payments, cash expenses, drawings and banking). It never
                reads a stored snapshot, so late settlements and back-dated
                entries propagate automatically and repeated same-day
                balancing cannot move it.
              </span>
            </div>
          </div>

          {todayDeposits.length > 0 && (
            <div className="paper-card td-card !p-2 md:!p-3">
              <div className="td-kicker mb-1 md:mb-1.5 flex items-center gap-1.5 md:gap-2">
                <Landmark className="w-3.5 h-3.5 md:w-4 md:h-4" />
                Banked today · {todayDeposits.length}{" "}
                {todayDeposits.length === 1 ? "entry" : "entries"}
              </div>
              <div className="space-y-1">
                {todayDeposits.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between gap-2 text-[10px] md:text-xs border-t first:border-t-0 pt-1 first:pt-0"
                  >
                    <span className="truncate">
                      <span className="font-semibold num">
                        {formatCurrency(d.amount, currency)}
                      </span>
                      {d.bankName ? ` · ${d.bankName}` : ""}
                      {d.reference ? ` · ${d.reference}` : ""}
                    </span>
                    <span className="text-ink-mute shrink-0">
                      {d.createdByName || ""}
                    </span>
                  </div>
                ))}
              </div>
              <div className="td-hint mt-1.5">
                Total banked today {formatCurrency(alreadyBankedToday, currency)}.
                You can bank again after more transactions — each deposit is
                a separate ledger entry.
              </div>
            </div>
          )}

          {/* Bank Deposit — the ONLY editable section. The calculated c/d and
              the physical count sit at the foot of the same card so the whole
              till position reads as one block. */}
          <div className="paper-card td-card !p-2 md:!p-3">
            <div className="td-kicker mb-1.5 md:mb-2 flex items-center gap-1.5 md:gap-2">
              <Landmark className="w-3.5 h-3.5 md:w-4 md:h-4" /> Cash Deposit to Bank
            </div>
            <div className="space-y-1.5 md:space-y-2">
              <div className="grid grid-cols-2 gap-1.5 md:gap-3">
                <div>
                  <label htmlFor="fs-deposit-ref" className="td-label">Reference / Slip #</label>
                  <input
                    id="fs-deposit-ref"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    className="input input-sm mt-0.5 num"
                    placeholder="Slip #"
                  />
                </div>
                <div>
                  <span className="td-label">Date (today)</span>
                  <div className="input input-sm mt-0.5 num flex items-center pointer-events-none truncate">
                    {formatDate(today)}
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-1.5 md:gap-3">
                <div>
                  <label htmlFor="fs-deposit-amount" className="td-label">Amount ({currency})</label>
                  <AmountInput
                    id="fs-deposit-amount"
                    min={0}
                    max={Math.max(0, currentTillCash)}
                    step="0.01"
                    value={depositAmount || ""}
                    onChange={(v) => setDepositAmount(v || 0)}
                    placeholder="0"
                    className="input input-sm mt-0.5 num text-right"
                    ariaLabel="Deposit amount"
                  />
                </div>
                <div>
                  <label htmlFor="fs-deposit-bank" className="td-label">
                    Bank / Account
                    {mruBank && (
                      <span className="td-hint hidden md:inline font-normal ml-1 normal-case tracking-normal">
                        — most-recently used auto-selected
                      </span>
                    )}
                  </label>
                  <input
                    id="fs-deposit-bank"
                    value={bankName}
                    onChange={(e) => setBankName(e.target.value)}
                    className="input input-sm mt-0.5"
                    placeholder="Stanbic Business ##3456"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="fs-deposit-notes" className="td-label">Notes</label>
                <textarea
                  id="fs-deposit-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="input input-sm mt-0.5 min-h-10 md:min-h-14"
                  placeholder="Optional"
                />
              </div>
            </div>

            {/* Calculated Balance c/d — read-only, promoted but compact */}
            <div className={cn(
              "mt-1.5 md:mt-2 rounded-md border px-2 md:px-3 py-1.5 md:py-2",
              closingBalance >= 0 ? "bg-magenta-reg/5 border-magenta-reg/30" : "bg-danger/5 border-danger/30"
            )}>
              <div className="td-kicker">
                Calculated Balance c/d · leftover cash (carries to tomorrow's b/f)
              </div>
              <div className={cn(
                "td-value num mt-0.5 break-words",
                "text-lg md:text-3xl",
                closingBalance >= 0 ? "text-ink" : "text-danger"
              )}>
                <MoneyText value={formatCurrency(closingBalance, currency)} />
              </div>
              <div className="td-hint mt-0.5">
                = Current till {formatCurrency(currentTillCash, currency)}
                {depositAmount > 0 && ` - new deposit ${formatCurrency(depositAmount, currency)}`}
              </div>
            </div>

            {/* Physical count + variance — read-only variance, optional count */}
            <div className="mt-1.5 md:mt-2 pt-1.5 md:pt-2 border-t">
              <div className="td-kicker mb-1 md:mb-1.5 flex items-center gap-1.5 md:gap-2">
                <Scale className="w-3.5 h-3.5 md:w-4 md:h-4" /> Physical Cash Count &amp; Variance (optional)
              </div>
              <div className="grid grid-cols-2 gap-1.5 md:gap-3">
                <div>
                  <label htmlFor="fs-physical-count" className="td-label">Physical count in till ({currency})</label>
                  <AmountInput
                    id="fs-physical-count"
                    min={0}
                    step="0.01"
                    value={physicalCashCount}
                    onChange={(v) => setPhysicalCashCount(v === 0 ? "" : String(v))}
                    placeholder="Leave blank to skip"
                    className="input input-sm mt-0.5 num text-right"
                    ariaLabel="Physical cash count in till"
                  />
                </div>
                <div>
                  <span className="td-label">Variance vs Calculated c/d</span>
                  <div className={cn(
                    "input input-sm mt-0.5 num text-right tabular-nums flex items-center justify-end pointer-events-none",
                    variance === null && "text-ink-mute",
                    variance !== null && variance > 0 && "text-success",
                    variance !== null && variance < 0 && "text-danger",
                  )}>
                    {variance === null ? "—" : formatCurrency(variance, currency)}
                  </div>
                </div>
              </div>
              <div className="td-hint mt-1 md:mt-1.5 hidden md:block">
                Recorded SEPARATELY from the Calculated c/d for audit purposes.
                Positive variance = surplus cash in till; negative = shortage.
                Both are persisted in the balancing snapshot without altering
                the b/f → c/d accounting chain.
              </div>
            </div>

            <div className="td-hint mt-1.5 md:mt-2 hidden md:flex items-start gap-1.5">
              <Info className="w-3 h-3 shrink-0 mt-0.5" />
              <span>
                Banking is strictly a Till → Bank transfer — NOT a sale,
                income or expense. A single entry reduces the Cashbook by
                the banked amount and increases the Bank Statement by the
                same, in one audit-tracked movement (never duplicated).
              </span>
            </div>
          </div>

          <div className="flex justify-end gap-1.5 md:gap-2 pt-1.5 md:pt-2 border-t">
            <button type="button" onClick={onClose} className="btn btn-outline btn-sm">
              Close
            </button>
            <button
              type="submit"
              disabled={saving || !bfReady}
              className="btn btn-primary btn-sm"
            >
              <ArrowUpRight className="w-3.5 h-3.5 md:w-4 md:h-4" />
              {saving ? "Saving..." : "Complete Balancing"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

/** Compact read-only row used inside the Cash Flow Summary card. NO
 *  input boxes, borders or editable controls — the value is a derived
 *  ledger figure displayed as plain text with contextual coloring. */
function ReadOnlyFlowRow({ label, value, currency, positive, negative, bold, loading }: {
  label: string; value: number; currency: string;
  positive?: boolean; negative?: boolean; bold?: boolean; loading?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-2 py-0.5">
      <span className={cn("text-ink-soft td-flow-body", bold && "font-bold text-ink")}>
        {label}
      </span>
      <span className={cn(
        "num tabular-nums",
        bold ? "td-flow-value font-bold text-ink" : "td-flow-body font-semibold",
        !bold && positive && "text-success",
        !bold && negative && "text-danger"
      )}>
        {loading ? "…" : <MoneyText value={formatCurrency(value, currency)} />}
      </span>
    </div>
  );
}

function StandingOrderModal({ order, currency, onClose, createdBy }: {
  order: StandingOrder | null; currency: string; onClose: () => void; createdBy: string | null;
}) {
  const upsert = useUpsertStandingOrder();
  const [form, setForm] = useState({
    kind: (order?.kind || "standing") as StandingOrderKind,
    name: order?.name || "", payee: order?.payee || "", amount: order?.amount || 0,
    frequency: (order?.frequency || "monthly") as StandingOrderFrequency,
    nextRunDate: order?.nextRunDate || todayISO(),
    account: order?.account || "", category: order?.category || "General",
    active: order?.active !== false,
    loanPrincipal: order?.loanPrincipal || 0, loanBalance: order?.loanBalance || 0,
    loanRate: order?.loanRate || 0, loanTermMonths: order?.loanTermMonths || 12,
    notes: order?.notes || "",
  });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return toast.error("Name required");
    if (form.amount <= 0) return toast.error("Amount must be > 0");
    try {
      await upsert.mutateAsync({
        id: order?.id, kind: form.kind, name: form.name.trim(),
        payee: form.payee.trim() || null, amount: form.amount, currency,
        frequency: form.frequency, nextRunDate: form.nextRunDate,
        account: form.account.trim() || null, category: form.category.trim() || "General",
        active: form.active,
        loanPrincipal: form.kind === "loan" ? form.loanPrincipal : null,
        loanBalance: form.kind === "loan" ? form.loanBalance : null,
        loanRate: form.kind === "loan" ? form.loanRate : null,
        loanTermMonths: form.kind === "loan" ? form.loanTermMonths : null,
        notes: form.notes.trim() || null, createdBy,
      });
      toast.success(order ? "Updated" : "Created");
      onClose();
    } catch (err) { toast.error(toErrorMessage(err, "Failed")); }
  };

  return (
    <div className="fixed inset-0 z-50 bg-ink/50 flex items-center justify-center p-2 md:p-4 animate-fade-in">
      <div className="paper-card w-full max-w-lg overflow-hidden max-h-[95dvh] flex flex-col">
        <div className="p-2.5 md:p-4 border-b flex items-center justify-between shrink-0">
          <div>
            <div className="td-kicker">{order ? "Edit" : "New"}</div>
            <h2 className="td-title">{form.kind === "loan" ? "Loan payment" : "Standing order"}</h2>
          </div>
          <button aria-label="Close" title="Close" onClick={onClose} className="btn btn-ghost h-7 w-7 md:h-9 md:w-9 p-0 tap-target"><X className="w-4 h-4" /></button>
        </div>
        <form onSubmit={submit} className="p-2.5 md:p-4 space-y-2 md:space-y-3 overflow-auto scroll-lined">
          <div className="grid grid-cols-2 gap-2">
            {(["standing", "loan"] as StandingOrderKind[]).map((k) => (
              <button key={k} type="button" onClick={() => setForm({ ...form, kind: k })} className={cn("td-card rounded-md border text-left transition", form.kind === k ? "border-ink bg-ink text-paper" : "border-line hover:border-ink")}>
                {k === "loan" ? <ArrowDownRight className="w-4 h-4" /> : <Repeat className="w-4 h-4" />}
                <div className="td-body font-semibold mt-0.5 md:mt-1">{k === "loan" ? "Loan payment" : "Standing order"}</div>
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <label htmlFor="fs-order-name" className="td-label">Name</label>
              <input id="fs-order-name" required autoFocus value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className="input input-sm mt-1" placeholder={form.kind === "loan" ? "Business loan" : "Office rent"} />
            </div>
            <div>
              <label htmlFor="fs-order-payee" className="td-label">Payee</label>
              <input id="fs-order-payee" value={form.payee} onChange={(e) => setForm({ ...form, payee: e.target.value })} className="input input-sm mt-1" placeholder="Bank / landlord / vendor" />
            </div>
            <div>
              <label htmlFor="fs-order-account" className="td-label">Account / ref</label>
              <input id="fs-order-account" value={form.account} onChange={(e) => setForm({ ...form, account: e.target.value })} className="input input-sm mt-1 num" />
            </div>
            <div>
              <label htmlFor="fs-order-amount" className="td-label">Amount ({currency})</label>
              <AmountInput id="fs-order-amount" min={0} step="0.01" required value={form.amount} onChange={(v) => setForm({ ...form, amount: v })} className="input input-sm mt-1 num text-right" ariaLabel="Recurring order amount" />
            </div>
            <div>
              <label htmlFor="fs-order-frequency" className="td-label">Frequency</label>
              <GlassSelect
                id="fs-order-frequency"
                value={form.frequency}
                onChange={(v) => setForm({ ...form, frequency: v as StandingOrderFrequency })}
                ariaLabel="Frequency"
                options={[
                  { value: "weekly", label: "Weekly" },
                  { value: "biweekly", label: "Bi-weekly" },
                  { value: "monthly", label: "Monthly" },
                  { value: "quarterly", label: "Quarterly" },
                  { value: "yearly", label: "Yearly" },
                ]}
                className="input input-sm select-glass mt-1"
              />
            </div>
            <div>
              <label htmlFor="fs-order-next" className="td-label">Next payment</label>
              <GlassDatePicker
                id="fs-order-next"
                value={form.nextRunDate}
                onChange={(v) => setForm({ ...form, nextRunDate: v })}
                ariaLabel="Next payment date"
                className="input input-sm select-glass mt-1"
              />
            </div>
            <div>
              <label htmlFor="fs-order-category" className="td-label">Category</label>
              <input id="fs-order-category" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} className="input input-sm mt-1" />
            </div>
          </div>
          {form.kind === "loan" && (
            <div className="grid grid-cols-2 gap-3 border-t pt-3">
              <div><label htmlFor="fs-loan-principal" className="td-label">Loan principal</label><AmountInput id="fs-loan-principal" min={0} step="0.01" value={form.loanPrincipal} onChange={(v) => setForm({ ...form, loanPrincipal: v })} className="input input-sm mt-1 num text-right" ariaLabel="Loan principal" /></div>
              <div><label htmlFor="fs-loan-balance" className="td-label">Current balance</label><AmountInput id="fs-loan-balance" min={0} step="0.01" value={form.loanBalance} onChange={(v) => setForm({ ...form, loanBalance: v })} className="input input-sm mt-1 num text-right" ariaLabel="Current loan balance" /></div>
              <div><label htmlFor="fs-loan-rate" className="td-label">Interest rate (% APR)</label><input id="fs-loan-rate" type="number" min={0} step="0.01" value={form.loanRate} onChange={(e) => setForm({ ...form, loanRate: Number(e.target.value) })} className="input input-sm mt-1 num text-right" /></div>
              <div><label htmlFor="fs-loan-term" className="td-label">Term (months)</label><input id="fs-loan-term" type="number" min={0} step="1" value={form.loanTermMonths} onChange={(e) => setForm({ ...form, loanTermMonths: Number(e.target.value) })} className="input input-sm mt-1 num text-right" /></div>
            </div>
          )}
          <div>
            <label htmlFor="fs-order-notes" className="td-label">Notes</label>
            <textarea id="fs-order-notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className="input input-sm mt-1 min-h-12 md:min-h-16" />
          </div>
          <label className="td-body inline-flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} />
            Active
          </label>
          <div className="flex justify-end gap-1.5 md:gap-2 pt-1.5 md:pt-2 border-t">
            <button type="button" onClick={onClose} className="btn btn-outline btn-sm">Cancel</button>
            <button type="submit" disabled={upsert.isPending} className="btn btn-primary btn-sm">
              <Plus className="w-3.5 h-3.5 md:w-4 md:h-4" />
              {upsert.isPending ? "Saving..." : order ? "Save" : "Add"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
