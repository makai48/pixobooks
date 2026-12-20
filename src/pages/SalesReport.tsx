import { useEffect, useMemo, useState } from "react";
import {
  Search,
  Download,
  Trash2,
  Receipt,
  FileText,
  X,
  Wallet,
  Plus,
  ScanBarcode,
  ShoppingBag,
  PauseCircle,
  Eye,
  EyeOff,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
} from "lucide-react";
import SubNav from "@/components/layout/SubNav";
import { toast } from "sonner";
import {
  useSales,
  useVoidSale,
  useSalePayments,
  useAddSalePayment,
} from "@/hooks/useSales";
import { usePaymentChannels } from "@/hooks/useSupplierPayments";
import { mobileMoneySelectOptions } from "@/lib/paymentChannels";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useEmployees } from "@/hooks/useEmployees";
import { useAuth } from "@/hooks/useAuth";
import { cn, download, formatCurrency, formatCompactCurrency, formatNumber, localISODate, todayISO } from "@/lib/utils";
import { byTransactionDateDesc, inDayRange } from "@/lib/salesReport";
import { buildPersonDirectory } from "@/lib/personIdentity";
import { DEFAULT_DATE_FORMAT, formatDateByPreference, formatDateTimeByPreference } from "@/lib/dateFormat";
import {
  DEFAULT_WEEK_START,
  RANGE_PRESET_OPTIONS,
  startOfWeekOn,
  weekStartsOn,
  type RangePreset,
} from "@/lib/week";
import type { DateFormat, PaymentMethod, Sale, WeekStart } from "@/types";
import DocumentView from "@/components/features/receipts/DocumentView";
import PrintablePortal from "@/components/features/receipts/PrintablePortal";
import ReceiptActions from "@/components/features/receipts/ReceiptActions";
import GlassSelect from "@/components/ui/GlassSelect";
import GlassDatePicker from "@/components/ui/GlassDatePicker";
import StatCard from "@/components/ui/StatCard";
import QueryErrorState from "@/components/common/QueryErrorState";
import { toErrorMessage } from "@/lib/utils";

export default function SalesReport() {
  const { can, canViewCosts, profile } = useAuth();
  const { data: fullSales = [], isLoading: fullLoading, isError: fullError, error: salesError, refetch: refetchSales } = useSales(5000);
  const sales = fullSales;
  const isLoading = fullLoading;
  const { data: settings } = useShopSettings();
  const { data: employees = [] } = useEmployees();
  const voidSale = useVoidSale();

  const [q, setQ] = useState("");
  /** The report opens on Today (per policy). Quick presets are Today,
   *  This Week, Last Week, This Month, This Year; manual date picks switch
   *  to "custom". Imported sales keep their original `created_at`, so they
   *  appear on their real days. */
  const [from, setFrom] = useState(todayISO());
  const [to, setTo] = useState(todayISO());
  const [rangePreset, setRangePreset] =
    useState<RangePreset | "custom">("today");
  const [rangeOffset, setRangeOffset] = useState(0);
  const [method, setMethod] = useState<"all" | PaymentMethod>("all");
  const [status, setStatus] = useState<"all" | "paid" | "partial" | "credit">("all");
  const [cashier, setCashier] = useState<string>("all");
  const [viewSale, setViewSale] = useState<Sale | null>(null);
  /** Voided documents stay in the ledger for audit; the list hides them by
   *  default so revenue rows and reversal rows are not mistaken for each
   *  other. The toggle reveals them without affecting any total (voided rows
   *  never contribute, whichever way the toggle is set). */
  const [showVoided, setShowVoided] = useState(false);
  const [showGeneralFilters, setShowGeneralFilters] = useState(false);

  // Canonical cashier identity: sales rows carry free-text cashier names, so
  // "Sheillah K", "sheillah  k" or a renamed profile would otherwise spawn
  // duplicate filter entries (SK1/SK2). Group by trimmed, single-spaced,
  // case-insensitive key and display the employee-register spelling when the
  // name matches a known employee, else the first-seen sales spelling.
  const cashierDisplay = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const s of sales) {
      const k = canonCashierKey(s.cashierName);
      if (!k || byKey.has(k)) continue;
      byKey.set(k, canonCashierName(s.cashierName));
    }
    for (const e of employees) {
      const k = canonCashierKey(e.name);
      if (k && byKey.has(k)) byKey.set(k, e.name.trim());
    }
    return byKey;
  }, [sales, employees]);

  // Rows show one canonical name per person, but people still search by the
  // old spelling or the email they know. Keep every registered alias
  // searchable, keyed by identity.
  const personDirectory = useMemo(() => buildPersonDirectory(employees), [employees]);
  const aliasesByPerson = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of employees) {
      const k = personDirectory.key(e.name, e.id);
      const aliases = [e.name, e.fullName, e.email]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      map.set(k, `${map.get(k) || ""} ${aliases}`);
    }
    return map;
  }, [employees, personDirectory]);

  const cashiers = useMemo(
    () => ["all", ...Array.from(cashierDisplay.values())],
    [cashierDisplay]
  );

  const initialsByCashier = useMemo(() => {
    // Keyed by canonical cashier key so name variants share one identity.
    const seen = new Map<string, { display: string; firstSale: string }>();
    for (const s of sales) {
      const k = canonCashierKey(s.cashierName);
      if (!k) continue;
      const prev = seen.get(k);
      if (!prev) {
        seen.set(k, {
          display: cashierDisplay.get(k) || canonCashierName(s.cashierName),
          firstSale: s.createdAt,
        });
      } else if (s.createdAt < prev.firstSale) {
        prev.firstSale = s.createdAt;
      }
    }
    const names = Array.from(seen.values());
    const registeredAt = new Map(
      employees.map((e) => [canonCashierKey(e.name), e.createdAt])
    );
    const baseInitials = (name: string) => {
      const parts = name.trim().split(/\s+/).filter(Boolean);
      if (parts.length >= 2) {
        return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
      }
      return (parts[0] || "?").slice(0, 2).toUpperCase();
    };

    const ordered = names
      .map((c) => ({
        ...c,
        initials: baseInitials(c.display),
        order: registeredAt.get(canonCashierKey(c.display)) || c.firstSale || "",
      }))
      .sort((a, b) => a.order.localeCompare(b.order) || a.display.localeCompare(b.display));

    const groups = new Map<string, string[]>();
    for (const c of ordered) {
      const list = groups.get(c.initials) || [];
      list.push(c.display);
      groups.set(c.initials, list);
    }

    const out = new Map<string, string>();
    for (const c of ordered) {
      const list = groups.get(c.initials) || [];
      out.set(
        canonCashierKey(c.display),
        list.length > 1
          ? `${c.initials}${list.indexOf(c.display) + 1}`
          : c.initials
      );
    }
    return out;
  }, [sales, employees, cashierDisplay]);

  /** Apply a current or historical report session without changing the
   *  geometry of the range controls. */
  const applySession = (preset: RangePreset, offset = 0) => {
    const family = preset === "lastWeek" ? "thisWeek" : preset;
    const sessionOffset = preset === "lastWeek" ? offset - 1 : offset;
    const range = resolveSessionRange(
      family,
      sessionOffset,
      settings?.weekStart ?? DEFAULT_WEEK_START
    );
    setFrom(localISODate(range.from));
    setTo(localISODate(range.to));
    setRangePreset(family);
    setRangeOffset(sessionOffset);
  };

  /** Quick range presets — Today is the default. */
  const applyPreset = (preset: RangePreset) => {
    applySession(preset);
  };

  const moveRange = (direction: -1 | 1) => {
    if (rangePreset === "custom") return;
    const nextOffset = rangeOffset + direction;
    if (nextOffset > 0) return;
    applySession(rangePreset, nextOffset);
  };

  const withinFilters = useMemo(() => {
    const rows = sales.filter((s) => {
      if (!inDayRange(s.createdAt, { from, to })) return false;
      if (method !== "all" && s.paymentMethod !== method) return false;
      if (status !== "all" && s.paymentStatus !== status) return false;
      if (cashier !== "all" && canonCashierKey(s.cashierName) !== canonCashierKey(cashier)) return false;
      if (q) {
        const query = q.toLowerCase();
        const personAliases =
          aliasesByPerson.get(personDirectory.key(s.cashierName, s.cashierId)) || "";
        return (
          s.number.toLowerCase().includes(query) ||
          (s.customerName || "").toLowerCase().includes(query) ||
          s.cashierName.toLowerCase().includes(query) ||
          personAliases.includes(query)
        );
      }
      return true;
    });
    // Always present newest transaction first, regardless of query order.
    return rows.sort(byTransactionDateDesc);
  }, [sales, q, from, to, method, status, cashier, aliasesByPerson, personDirectory]);

  /** Voided rows matching the current filters but hidden by the toggle. */
  const hiddenVoidedCount = useMemo(
    () => withinFilters.reduce((n, s) => n + (s.voidedAt ? 1 : 0), 0),
    [withinFilters]
  );

  const filtered = useMemo(
    () => (showVoided ? withinFilters : withinFilters.filter((s) => !s.voidedAt)),
    [withinFilters, showVoided]
  );
  const [rowLimit, setRowLimit] = useState(250);

  useEffect(() => {
    setRowLimit(250);
  }, [from, to, q, method, status, cashier, showVoided]);

  const visibleFiltered = useMemo(
    () => filtered.slice(0, rowLimit),
    [filtered, rowLimit]
  );

  const totals = useMemo(() => {
    // Voided documents are reversal pairs: they remain in the list for the
    // audit trail but contribute nothing to revenue, cash or margin.
    return filtered
      .filter((s) => !s.voidedAt)
      .reduce(
        (acc, s) => {
          acc.total += s.total;
          acc.paid += s.amountPaid;
          acc.due += s.amountDue;
          acc.cost += s.cost;
          acc.profit += s.profit;
          acc.tax += s.tax;
          return acc;
        },
        { total: 0, paid: 0, due: 0, cost: 0, profit: 0, tax: 0 }
      );
  }, [filtered]);

  const exportCsv = () => {
    const header = ["Number", "Date", "Cashier", "Customer", "Method", "Status", "Subtotal", "Tax", "Total", "Paid", "Due"];
    if (canViewCosts) header.push("Cost", "Profit");
    const rows = [
      header,
      ...filtered.map((s) => {
        const row = [
          s.number,
          // The business-local day the sale happened (imported sales keep
          // their real timestamp), plus the local time of day.
          `${localISODate(s.createdAt)} ${new Date(s.createdAt).toLocaleTimeString(undefined, {
            hour: "2-digit",
            minute: "2-digit",
          })}`,
          s.cashierName,
          s.customerName || "Walk-in",
          s.paymentMethod,
          s.voidedAt ? "VOIDED" : s.paymentStatus,
          s.subtotal.toFixed(2),
          s.tax.toFixed(2),
          s.total.toFixed(2),
          s.amountPaid.toFixed(2),
          s.amountDue.toFixed(2),
        ];
        if (canViewCosts) row.push(s.cost.toFixed(2), s.profit.toFixed(2));
        return row;
      }),
    ];
    download(`sales-${from}-to-${to}.csv`, rows.map((r) => r.join(",")).join("\n"));
    toast.success("CSV exported");
  };

  const currency = settings?.currency || "USD";
  const money = (n: number) =>
    Math.abs(n) >= 1_000_000 ? formatCompactCurrency(n, currency) : formatCurrency(n, currency);

  return (
    <div className="p-2.5 md:p-6 space-y-2 md:space-y-4">
      <SubNav
        items={[
          { to: "/", label: "POS", icon: ScanBarcode, end: true },
          { to: "/sales-report", label: "Sales", icon: ShoppingBag },
          { to: "/held", label: "Held Tickets", icon: PauseCircle },
          { to: "/quotes", label: "Quotes", icon: FileText },
        ]}
      />
      <div className="grid grid-cols-3 md:grid-cols-4 gap-1.5 md:gap-3">
        <StatCard
          label="Revenue"
          value={money(totals.total)}
          fullValue={formatCurrency(totals.total, currency)}
        />
        <StatCard
          label="Collected"
          value={money(totals.paid)}
          fullValue={formatCurrency(totals.paid, currency)}
        />
        <StatCard
          label="Outstanding"
          value={money(totals.due)}
          fullValue={formatCurrency(totals.due, currency)}
        />
        <div className="hidden md:block">
          <StatCard
            label="Sales in period"
            value={String(filtered.filter((s) => !s.voidedAt).length)}
          />
        </div>
      </div>

      {canViewCosts && (
        <div className="grid grid-cols-3 gap-1.5 md:gap-3">
          <StatCard
            label="Cost of goods"
            value={money(totals.cost)}
            fullValue={formatCurrency(totals.cost, currency)}
          />
          <StatCard
            label="Gross profit"
            value={money(totals.profit)}
            fullValue={formatCurrency(totals.profit, currency)}
          />
          <StatCard
            label="Tax collected"
            value={money(totals.tax)}
            fullValue={formatCurrency(totals.tax, currency)}
          />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5 md:gap-2 max-md:flex-nowrap max-md:gap-0.5">
        <button
          type="button"
          aria-label="Previous report session"
          onClick={() => moveRange(-1)}
          disabled={rangePreset === "custom"}
          className="input input-sm select-glass inline-flex h-8 w-8 items-center justify-center p-0 disabled:cursor-not-allowed disabled:opacity-35"
        >
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
        </button>
        <GlassSelect
          id="sr-range"
          value={rangeSelectValue(rangePreset, rangeOffset)}
          onChange={(value) => applyPreset(value as RangePreset)}
          ariaLabel="Report range"
          options={RANGE_PRESET_OPTIONS
            .filter((p) => p.id !== "lastWeek")
            .map((p) => ({
              value: p.id,
              label: p.id === "thisYear" ? String(new Date().getFullYear()) : p.label,
            }))}
          selectedLabel={rangeSessionLabel(
            rangePreset,
            rangeOffset,
            settings?.dateFormat ?? DEFAULT_DATE_FORMAT
          )}
          noTruncate
          triggerHeadroom={0.25}
          menuHeadroom={0.25}
          triggerChromePx={36}
          menuChromePx={48}
          menuScale={0.83}
          className="input input-sm select-glass max-md:text-[9px]"
        />
        <button
          type="button"
          aria-label="Next report session"
          onClick={() => moveRange(1)}
          disabled={rangePreset === "custom" || rangeOffset >= 0}
          className="input input-sm select-glass inline-flex h-8 w-8 items-center justify-center p-0 disabled:cursor-not-allowed disabled:opacity-35"
        >
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
        </button>
        <label htmlFor="sr-filter-visibility" className="label text-[8px] md:text-[9px] text-ink-mute ml-1 max-md:hidden">
          Filters
        </label>
        <GlassSelect
          id="sr-filter-visibility"
          value={showGeneralFilters ? "show" : "hide"}
          onChange={(value) => setShowGeneralFilters(value === "show")}
          ariaLabel="General filters visibility"
          options={[
            { value: "show", label: "Show filters" },
            { value: "hide", label: "Hide filters" },
          ]}
          noTruncate
          triggerHeadroom={0.2}
          menuHeadroom={0.2}
          triggerChromePx={36}
          menuChromePx={48}
          className="input input-sm select-glass hidden md:flex"
        />
        <button
          type="button"
          aria-label={showGeneralFilters ? "Hide filters" : "Show filters"}
          aria-expanded={showGeneralFilters}
          onClick={() => setShowGeneralFilters((visible) => !visible)}
          className="input input-sm select-glass inline-flex h-8 w-8 max-md:ml-2 items-center justify-center p-0 md:hidden"
        >
          <ChevronDown
            className={cn(
              "h-4 w-4 transition-transform",
              showGeneralFilters && "rotate-180"
            )}
            aria-hidden="true"
          />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-pressed={showVoided}
            onClick={() => setShowVoided((v) => !v)}
            title={
              showVoided
                ? "Hide voided sales from the list"
                : "Include voided sales in the list"
            }
            className={cn(
              "chip border px-1.5 md:px-2 h-6 text-[9px] md:text-[10px] transition inline-flex items-center gap-1 whitespace-nowrap",
              showVoided
                ? "bg-danger/10 text-danger border-danger/40"
                : "border-line text-ink-mute hover:border-ink hover:text-ink"
            )}
          >
            {showVoided ? (
              <EyeOff className="w-3 h-3 shrink-0" aria-hidden="true" />
            ) : (
              <Eye className="w-3 h-3 shrink-0" aria-hidden="true" />
            )}
            <span>{showVoided ? "Hide voided" : "Show voided"}</span>
          </button>
          <button
            type="button"
            onClick={exportCsv}
            aria-label="Download CSV"
            title="Download CSV"
            className="btn btn-primary btn-sm h-7 shrink-0 gap-1 px-2 text-[9px]"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
            CSV
          </button>
        </div>
      </div>

      {showGeneralFilters && <div className="paper-card p-2.5 md:p-4 grid grid-cols-2 items-end gap-x-2 gap-y-2 md:grid-cols-6 md:gap-3">
        <div className="relative col-span-2 md:col-span-2 flex items-center gap-1.5 md:gap-3 min-w-0">
          <div className="relative max-md:flex-1 max-md:min-w-0 md:flex-1 md:min-w-0">
            <Search className="w-3.5 h-3.5 md:w-4 md:h-4 absolute left-2 md:left-3 top-1/2 -translate-y-1/2 text-ink-mute pointer-events-none" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Number, customer, cashier" aria-label="Search sales by number, customer or cashier" className="input input-sm pl-7 md:pl-9" />
          </div>
          <GlassSelect
            value={cashier}
            onChange={setCashier}
            ariaLabel="Cashier"
            options={cashiers.map((c) => ({
              value: c,
              label: c === "all" ? "All cashiers" : c,
            }))}
            className="input input-sm select-glass min-w-0 max-md:w-[104px] max-md:flex-none max-md:px-1.5 md:hidden"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor="sr-from" className="label max-md:text-[9px] max-md:whitespace-nowrap">From</label>
          <GlassDatePicker id="sr-from" value={from} onChange={(v) => { setFrom(v); setRangePreset("custom"); setRangeOffset(0); }} ariaLabel="From date" className="input input-sm select-glass w-full min-w-0 whitespace-nowrap max-md:px-1.5 md:mt-1" placeholder="Any date" allowClear fullWidth dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT} />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor="sr-to" className="label max-md:text-[9px] max-md:whitespace-nowrap">To</label>
          <GlassDatePicker id="sr-to" value={to} onChange={(v) => { setTo(v); setRangePreset("custom"); setRangeOffset(0); }} ariaLabel="To date" className="input input-sm select-glass w-full min-w-0 whitespace-nowrap max-md:px-1.5 md:mt-1" placeholder="Any date" allowClear fullWidth dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT} />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor="sr-payment" className="label max-md:text-[9px] max-md:whitespace-nowrap">Payment</label>
          <GlassSelect
            id="sr-payment"
            value={method}
            onChange={(v) => setMethod(v as PaymentMethod | "all")}
            ariaLabel="Payment method"
            options={[
              { value: "all", label: "All methods" },
              { value: "cash", label: "Cash" },
              { value: "card", label: "Card" },
              { value: "transfer", label: "Wire" },
              { value: "mobile_money", label: "Mobile Money" },
              { value: "credit", label: "Credit" },
              { value: "partial", label: "Partial" },
            ]}
            className="input input-sm select-glass w-full min-w-0 max-md:px-1.5 md:mt-1"
          />
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <label htmlFor="sr-status" className="label max-md:text-[9px] max-md:whitespace-nowrap">Status</label>
          <GlassSelect
            id="sr-status"
            value={status}
            onChange={(v) => setStatus(v as typeof status)}
            ariaLabel="Payment status"
            options={[
               { value: "all", label: "All statuses" },
              { value: "paid", label: "Paid" },
              { value: "partial", label: "Partial" },
              { value: "credit", label: "Credit" },
            ]}
            className="input input-sm select-glass w-full min-w-0 max-md:px-1.5 md:mt-1"
          />
        </div>
      </div>}

      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="text-[10px] md:text-xs text-ink-mute inline-flex items-center gap-1.5 md:gap-2">
          <Receipt className="w-3 h-3 md:w-3.5 md:h-3.5 shrink-0" />
          {filtered.length} of {sales.length}{" "}
          <span className="md:hidden">sales</span>
          <span className="hidden md:inline">transactions · tap any row to view receipt / invoice</span>
          {!showVoided && hiddenVoidedCount > 0 && (
            <span className="text-danger/80 whitespace-nowrap">
              · {hiddenVoidedCount} voided hidden
            </span>
          )}
        </div>
        <div className="hidden gap-1 md:flex md:gap-2 md:flex-wrap">
          <div className="hidden md:block">
            <GlassSelect
              value={cashier}
              onChange={setCashier}
              ariaLabel="Cashier"
              options={cashiers.map((c) => ({
                value: c,
                label: c === "all" ? "All cashiers" : c,
              }))}
              triggerHeadroom={0.25}
              className="input input-sm select-glass"
            />
          </div>
        </div>
      </div>

      {/* Ultra-compact transaction rows — vertical space reduced ~81% */}
      <div className="paper-card overflow-hidden">
        {isLoading ? (
          <div className="p-6 md:p-8 text-center text-ink-mute text-sm">Loading...</div>
        ) : fullError && sales.length === 0 ? (
          <QueryErrorState
            error={salesError}
            onRetry={() => refetchSales()}
            title="Sales could not be loaded"
            className="border-0"
          />
        ) : filtered.length === 0 ? (
          <div className="p-8 md:p-10 text-center text-ink-mute text-sm">
            <div>No transactions in this range.</div>
            {!showVoided && hiddenVoidedCount > 0 && (
              <button
                type="button"
                onClick={() => setShowVoided(true)}
                className="mt-2 inline-flex items-center gap-1.5 text-danger font-semibold hover:underline"
              >
                <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                {hiddenVoidedCount} voided sale
                {hiddenVoidedCount === 1 ? "" : "s"} hidden — show
              </button>
            )}
          </div>
        ) : (
          <div className="divide-y">
            {visibleFiltered.map((s) => (
              <TransactionRow
                key={s.id}
                sale={s}
                currency={currency}
                dateFormat={settings?.dateFormat ?? DEFAULT_DATE_FORMAT}
                initials={initialsByCashier.get(canonCashierKey(s.cashierName)) || canonCashierName(s.cashierName).slice(0, 2).toUpperCase()}
                canViewCosts={canViewCosts}
                canVoid={can("sales.void") || can("pos.void")}
                onClick={() => setViewSale(s)}
                onVoid={() => {
                  const reason = window.prompt(
                    `Void sale ${s.number}?\n\nStock is returned to inventory and the document is marked VOID (kept for audit).\n\nReason (optional):`,
                    ""
                  );
                  if (reason === null) return;
                  voidSale.mutate(
                    { id: s.id, reason },
                    {
                      onSuccess: () => toast.success("Sale voided — stock returned"),
                      onError: (e) =>
                        toast.error(toErrorMessage(e, "Void failed")),
                    }
                  );
                }}
              />
            ))}
            {visibleFiltered.length < filtered.length && (
              <div className="flex justify-center p-3">
                <button
                  type="button"
                  onClick={() => setRowLimit((limit) => limit + 250)}
                  className="btn btn-ghost btn-sm"
                >
                  Load more transactions ({filtered.length - visibleFiltered.length} remaining)
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {viewSale && settings && (
        <TransactionViewer
          sale={viewSale}
          onClose={() => setViewSale(null)}
          settings={settings}
          canCollect={(can("pos.credit") || can("pos.sell")) && !viewSale.voidedAt}
          cashier={{
            id: profile?.id || null,
            name: profile?.name || "Unknown",
          }}
        />
      )}
    </div>
  );
}

/* Dense single-line transaction row — replaces the previous ~100px card */
function TransactionRow({
  sale,
  currency,
  dateFormat,
  initials,
  canViewCosts,
  canVoid,
  onClick,
  onVoid,
}: {
  sale: Sale;
  currency: string;
  dateFormat: DateFormat;
  initials: string;
  canViewCosts: boolean;
  canVoid: boolean;
  onClick: () => void;
  onVoid: () => void;
}) {
  const totalQty = sale.lines.reduce((sum, l) => sum + l.qty, 0);
  const rawCustomer = sale.customerName?.trim();
  const customer =
    !rawCustomer || rawCustomer.toLowerCase() === "walk-in customer"
      ? "Walk-in"
      : rawCustomer;
  const methodLabel =
    sale.paymentMethod === "transfer"
      ? "Wire"
      : sale.paymentMethod === "cash"
      ? "Cash"
      : sale.paymentMethod === "card"
      ? "Card"
      : sale.paymentMethod === "mobile_money"
      ? "MoMo"
      : sale.paymentMethod === "credit"
      ? "Credit"
      : "Partial";

  const statusMeta = {
    paid: "bg-success/10 text-success border-success/30",
    partial: "bg-yellow-reg/10 text-yellow-reg border-yellow-reg/40",
    credit: "bg-danger/10 text-danger border-danger/30",
  }[sale.paymentStatus];

  // A total of ten million or more is eight figures wide — wider than the
  // phone's amount track, so the phone shows it in millions ("10.9m") and
  // drops the "Abt" prefix from the recency. Desktop keeps both in full.
  const bigTotal = Math.abs(sale.total) > 9_999_999;
  const desktopWhen = transactionWhen(sale.createdAt, false, dateFormat);
  const mobileWhen = transactionWhen(sale.createdAt, true, dateFormat, bigTotal);
  const fullWhen = formatDateTimeByPreference(sale.createdAt, dateFormat);

  return (
    <div className="flex items-center h-[27px] max-md:h-[21px] hover:bg-paper/50 transition text-[11px] leading-tight">
      <button
        onClick={onClick}
         className="flex-1 flex items-center gap-1.5 md:gap-2 px-2 max-md:pr-1 py-1 max-md:py-0 min-w-0 text-left max-md:grid max-md:grid-cols-[44px_16px_minmax(0,1fr)_66px_38px_56px] max-md:gap-x-0.5 h-full"
        title={`${customer} · ${sale.number}`}
      >
        <span
          className={cn(
          "shrink-0 rounded-full border px-1.5 py-px text-[8px] uppercase tracking-widest font-bold max-md:justify-self-start max-md:leading-none",
            sale.voidedAt
              ? "bg-danger/10 text-danger border-danger/40"
              : sale.paymentMethod === "transfer" && sale.paymentStatus === "paid"
              ? "bg-cyan-reg/10 text-cyan-reg border-cyan-reg/30"
              : statusMeta
          )}
          title={
            sale.voidedAt
              ? `Voided${sale.voidReason ? `: ${sale.voidReason}` : ""}`
              : methodLabel
          }
        >
          {sale.voidedAt ? "VOID" : methodLabel.slice(0, 4)}
        </span>
        <span
          className="shrink-0 text-ink-mute hidden md:inline-flex items-center gap-0.5"
          title={sale.documentType}
        >
          {sale.documentType === "invoice" ? (
            <FileText className="w-2.5 h-2.5" />
          ) : (
            <Receipt className="w-2.5 h-2.5" />
          )}
        </span>
        <span className="font-semibold truncate text-ink shrink-0 max-w-[110px] hidden md:inline">
          {sale.cashierName}
        </span>
        {sale.voidedAt && (
          <span
            className="chip hidden lg:inline-flex border border-danger/40 bg-danger/10 text-danger shrink-0 text-[8px] md:text-[9px] px-1 md:px-1.5 py-px uppercase tracking-wide font-bold"
            title={`Voided ${formatDateTimeByPreference(sale.voidedAt, dateFormat)}${sale.voidedByName ? ` by ${sale.voidedByName}` : ""}${sale.voidReason ? ` — ${sale.voidReason}` : ""}`}
          >
            void
          </span>
        )}
        <span
          className="shrink-0 md:hidden inline-flex items-center justify-start text-[11px] font-bold text-ink max-md:leading-none max-md:mr-2"
          title={sale.cashierName}
        >
          {initials}
        </span>
        <span className="min-w-0 flex flex-col leading-tight md:flex-1 md:flex-row md:items-baseline md:gap-1 max-md:contents">
          <span className="truncate max-md:min-w-0 max-md:w-full max-md:justify-self-start max-md:leading-none">
            <span className="text-ink font-medium max-md:ml-2">{customer}</span>
            <span className="opacity-70 hidden md:inline"> by {methodLabel}</span>
          </span>
          <span className="text-[10px] text-ink-mute md:hidden max-md:w-[66px] max-md:justify-self-start max-md:leading-none max-md:text-[9px] max-md:text-left truncate" title={fullWhen}>
            {mobileWhen}
          </span>
        </span>
        <span className="font-mono text-[9px] text-ink-mute shrink-0 hidden md:inline">
          {sale.number}
        </span>
        <span className="num text-ink-mute shrink-0 whitespace-nowrap max-md:justify-self-end max-md:w-full max-md:grid max-md:grid-cols-[1fr_auto] max-md:gap-1 max-md:leading-none max-md:text-[10px] max-md:font-bold inline-flex items-baseline justify-end gap-1">
          <span className="text-right">{totalQty}</span>
          <span className="text-left">{totalQty === 1 ? "Item" : "Items"}</span>
        </span>
        <span className="text-ink-mute shrink-0 hidden md:inline-flex items-center gap-1" title={fullWhen}>
          {desktopWhen}
        </span>
        <span
          className={cn(
            "num font-bold shrink-0 md:min-w-[70px] text-right max-md:justify-self-end max-md:leading-none",
            sale.voidedAt ? "text-ink-mute line-through" : "text-ink"
          )}
        >
          <span className="hidden md:inline">{formatCurrency(sale.total, currency)}</span>
          <span
            className="md:hidden"
            title={bigTotal ? formatCurrency(sale.total, currency) : undefined}
          >
            {bigTotal ? compactMillions(sale.total) : formatNumber(sale.total, currency)}
          </span>
        </span>
        {sale.amountDue > 0 && !sale.voidedAt && (
          <span className="num text-danger shrink-0 hidden md:inline text-[10px]">
            ({formatCurrency(sale.amountDue, currency)} due)
          </span>
        )}
        {canViewCosts && sale.profit !== 0 && (
          <span
            className={cn(
              "num shrink-0 text-[10px] hidden lg:inline",
              sale.profit >= 0 ? "text-success" : "text-danger"
            )}
          >
            {sale.profit >= 0 ? "+" : ""}
            {formatCurrency(sale.profit, currency)}
          </span>
        )}
      </button>
      {canVoid && !sale.voidedAt && (
        <button
          onClick={(e) => {
            e.stopPropagation();
            onVoid();
          }}
          className="px-1.5 h-6 max-md:h-full max-md:w-4 max-md:px-0 shrink-0 inline-flex items-center justify-center text-danger hover:bg-danger/10 rounded"
          title="Void sale (returns stock, reverses the document)"
        >
          <Trash2 className="w-3 h-3 max-md:w-2.5 max-md:h-2.5" />
        </button>
      )}
    </div>
  );
}

function TransactionViewer({
  sale,
  onClose,
  settings,
  canCollect,
  cashier,
}: {
  sale: Sale;
  onClose: () => void;
  settings: import("@/types").Settings;
  canCollect: boolean;
  cashier: { id: string | null; name: string };
}) {
  const { data: payments = [] } = useSalePayments(sale.id);
  const addPayment = useAddSalePayment();
  const [addOpen, setAddOpen] = useState(false);
  const [payAmount, setPayAmount] = useState(sale.amountDue);
  const [payMethod, setPayMethod] = useState<PaymentMethod>("cash");
  const [payChannelId, setPayChannelId] = useState("");
  const { data: paymentChannels = [] } = usePaymentChannels();

  const collect = async () => {
    if (payAmount <= 0) return toast.error("Amount must be > 0");
    try {
      const updated = await addPayment.mutateAsync({
        saleId: sale.id,
        amount: payAmount,
        paymentMethod: payMethod,
        paymentChannelId: payMethod === "mobile_money" ? payChannelId || null : null,
        receivedBy: cashier.id,
        receivedByName: cashier.name,
        idempotencyKey:
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      });
      if (updated.amountDue <= 0) {
        toast.success("Balance cleared — final receipt issued");
      } else {
        toast.success(`Collected ${formatCurrency(payAmount, settings.currency)}`);
      }
      setAddOpen(false);
      setPayAmount(updated.amountDue);
    } catch (err) {
      toast.error(toErrorMessage(err, "Failed"));
    }
  };

  const isInvoice = sale.documentType === "invoice" || sale.amountDue > 0;

  return (
    <>
      <div className="fixed inset-0 z-50 bg-ink/40 flex items-center justify-center p-2 sm:p-4 animate-fade-in no-print">
        <div
          className={cn(
            "paper-card rounded-lg w-full shadow-2xl overflow-hidden flex flex-col max-h-[95dvh]",
            isInvoice ? "max-w-3xl" : "max-w-md"
          )}
        >
          <div className="p-3 sm:p-4 border-b flex items-center justify-between shrink-0">
            <div>
              <div className="text-[10px] sm:text-[11px] uppercase tracking-widest text-ink-mute">
                {sale.voidedAt ? "Voided document" : isInvoice ? "Credit invoice" : "Sales receipt"}
              </div>
              <div className="font-display text-base sm:text-lg font-bold text-ink">{sale.number}</div>
            </div>
            <button aria-label="Close" title="Close"
              onClick={onClose}
              className="rounded-md h-8 w-8 flex items-center justify-center hover:bg-ink/5 text-ink tap-target"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {sale.voidedAt && (
            <div className="border-b border-danger/30 bg-danger/10 px-3 sm:px-4 py-2 text-[11px] text-danger shrink-0">
              <span className="font-semibold uppercase tracking-wide">Voided</span>
              {" · "}
              {formatDateTimeByPreference(sale.voidedAt, settings.dateFormat)}
              {sale.voidedByName ? ` · ${sale.voidedByName}` : ""}
              {sale.voidReason ? ` · ${sale.voidReason}` : ""}
              <div className="text-[10px] text-danger/80">
                Stock returned to inventory. This document is excluded from revenue
                {sale.amountDue > 0 ? " and no further payment can be collected." : "."}
              </div>
            </div>
          )}

          <div className="overflow-auto bg-paper">
            <DocumentView sale={sale} settings={settings} payments={payments} />
          </div>

          <ReceiptActions
            sale={sale}
            settings={settings}
            payments={payments}
            onClose={onClose}
            extra={
              sale.amountDue > 0 && canCollect && !addOpen ? (
                <button
                  onClick={() => setAddOpen(true)}
                  className="btn btn-accent flex-1 h-10 text-xs sm:text-sm"
                >
                  <Plus className="w-4 h-4 shrink-0" /> Collect
                </button>
              ) : undefined
            }
          />
          {addOpen && sale.amountDue > 0 && (
            <div className="border-t bg-card p-3 sm:p-4 space-y-2">
              <div className="flex items-center gap-2">
                <GlassSelect
                  value={payMethod}
                  onChange={(v) => setPayMethod(v as PaymentMethod)}
                  ariaLabel="Payment method"
                  options={[
                    { value: "cash", label: "Cash" },
                    { value: "card", label: "Card" },
                    { value: "transfer", label: "Wire" },
                    { value: "mobile_money", label: "Mobile Money" },
                  ]}
                  className="input select-glass h-10"
                />
                <input
                  autoFocus
                  type="number"
                  min={0}
                  max={sale.amountDue}
                  step="0.01"
                  value={payAmount}
                  onChange={(e) => setPayAmount(Math.max(0, Math.min(sale.amountDue, Number(e.target.value))))}
                  className="input h-10 flex-1 text-right num text-ink border-line"
                />
              </div>
              {payMethod === "mobile_money" && (
                <GlassSelect
                  value={payChannelId}
                  onChange={setPayChannelId}
                  ariaLabel="Mobile money channel"
                  options={mobileMoneySelectOptions(paymentChannels)}
                  className="input select-glass h-10 w-full"
                />
              )}
              <div className="flex gap-2">
                <button onClick={() => setAddOpen(false)} className="btn btn-outline flex-1 !text-ink !border-line">Cancel</button>
                <button onClick={collect} disabled={addPayment.isPending} className="btn btn-primary flex-1">
                  <Wallet className="w-4 h-4" /> Confirm
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      {/* Portal — ONLY this content is printed */}
      <PrintablePortal>
        <DocumentView sale={sale} settings={settings} payments={payments} />
      </PrintablePortal>
    </>
  );
}

/** Collapse whitespace variants of a cashier name to one display spelling. */
function canonCashierName(n: string): string {
  return (n || "").trim().replace(/\s+/g, " ");
}

function shiftedDate(date: Date, days: number): Date {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function rangeSelectValue(
  preset: RangePreset | "custom",
  offset: number
): string {
  if (preset === "custom") return "custom";
  if (preset === "thisWeek" && offset === -1) return "lastWeek";
  return preset;
}

function rangeSessionLabel(
  preset: RangePreset | "custom",
  offset: number,
  dateFormat: DateFormat
): string {
  if (preset === "custom") return "Custom range";

  if (preset === "today") {
    if (offset === 0) return "Today";
    if (offset === -1) return "Yesterday";
    return formatDateByPreference(shiftedDate(new Date(), offset), dateFormat);
  }

  if (preset === "thisWeek") {
    if (offset === 0) return "This Week";
    if (offset === -1) return "Last Week";
    return formatDateByPreference(shiftedDate(new Date(), offset * 7), dateFormat);
  }

  if (preset === "thisMonth") {
    if (offset === 0) return "This Month";
    if (offset === -1) return "Last Month";
    return formatDateByPreference(new Date(new Date().getFullYear(), new Date().getMonth() + offset, 1), dateFormat);
  }

  if (offset === 0) return String(new Date().getFullYear());
  if (offset === -1) return "Last Year";
  return String(new Date().getFullYear() + offset);
}

function resolveSessionRange(
  preset: RangePreset,
  offset: number,
  weekStart: WeekStart
): { from: Date; to: Date } {
  const now = new Date();
  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const todayEnd = new Date(now);
  todayEnd.setHours(23, 59, 59, 999);

  if (preset === "today") {
    const from = shiftedDate(todayStart, offset);
    const to = new Date(from);
    to.setHours(23, 59, 59, 999);
    return { from, to };
  }

  if (preset === "thisWeek") {
    const currentStart = startOfWeekOn(now, weekStartsOn(weekStart));
    const from = shiftedDate(currentStart, offset * 7);
    const to = offset === 0
      ? todayEnd
      : new Date(shiftedDate(from, 7).getTime() - 1);
    return { from, to };
  }

  if (preset === "thisMonth") {
    const from = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    const to = offset === 0
      ? todayEnd
      : new Date(now.getFullYear(), now.getMonth() + offset + 1, 1).getTime() - 1;
    return { from, to: new Date(to) };
  }

  const from = new Date(now.getFullYear() + offset, 0, 1);
  const to = offset === 0
    ? todayEnd
    : new Date(now.getFullYear() + offset + 1, 0, 1).getTime() - 1;
  return { from, to: new Date(to) };
}

/**
 * Compact transaction timing for the dense report rows.
 *
 * Today is represented only by elapsed time. A transaction from yesterday
 * remains elapsed-time based for the first six hours of the new day; after
 * that it is simply "Yesterday". Older transactions show their date only.
 */
function transactionWhen(
  createdAt: string,
  compact: boolean,
  dateFormat: DateFormat,
  dropAbt = false
): string {
  const created = new Date(createdAt);
  const now = new Date();
  const createdDay = localISODate(created);
  const today = localISODate(now);
  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = localISODate(yesterdayDate);
  const elapsedHours = Math.max(0, now.getTime() - created.getTime()) / 3_600_000;

  if (createdDay === today || (createdDay === yesterday && elapsedHours <= 6)) {
    const minutes = Math.max(1, Math.floor((elapsedHours * 60)));
    if (minutes < 60) {
      return compact
        ? `${dropAbt ? "" : "Abt "}${minutes}min ago`
        : `About ${minutes} min${minutes === 1 ? "" : "s"} ago`;
    }

    const hours = Math.max(1, Math.floor(minutes / 60));
    return compact
      ? `${dropAbt ? "" : "Abt "}${hours}hr${hours === 1 ? "" : "s"} ago`
      : `About ${hours} hr${hours === 1 ? "" : "s"} ago`;
  }

  if (createdDay === yesterday) return "Yesterday";
  return formatDateByPreference(createdAt, dateFormat, compact);
}

/**
 * Phone-only contraction of a big total: 10,900,000 reads "10.9m".
 *
 * From ten million up (`bigTotal`), the eight-figure amount is wider than the
 * phone's amount track and would spill leftwards over the quantity, so it is
 * shown in millions with one decimal. The digits are TRUNCATED, never rounded
 * up, so the row cannot overstate what was taken. Desktop still prints the
 * full amount, and the cell keeps the full value in its `title`.
 */
function compactMillions(value: number): string {
  const millions = Math.trunc((Math.abs(value) / 1_000_000) * 10) / 10;
  const text = Number.isInteger(millions) ? `${millions}` : millions.toFixed(1);
  return `${value < 0 ? "-" : ""}${text}m`;
}

/** Grouping key for a cashier name — case-insensitive, whitespace-insensitive. */
function canonCashierKey(n: string): string {
  return canonCashierName(n).toLowerCase();
}

