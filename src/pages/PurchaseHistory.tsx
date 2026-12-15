import { useMemo, useState } from "react";
import {
  BarChart3,
  CalendarDays,
  ChevronDown,
  Download,
  ExternalLink,
  History,
  LineChart as LineChartIcon,
  PackageCheck,
  Printer,
  Search,
  TrendingDown,
  TrendingUp,
  X,
} from "lucide-react";
import { useAuth } from "@/hooks/useAuth";
import { useItems } from "@/hooks/useItems";
import { usePurchaseOrders } from "@/hooks/usePurchaseOrders";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useUnitConversions } from "@/hooks/useUnitConversions";
import { useUoms } from "@/hooks/useUoms";
import { useStockMovements } from "@/hooks/useStockMovements";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import StatCard from "@/components/ui/StatCard";
import BarChart from "@/components/charts/BarChart";
import LineChart from "@/components/charts/LineChart";
import QueryErrorState from "@/components/common/QueryErrorState";
import { useDialogA11y } from "@/lib/useDialogA11y";
import { themeColor } from "@/lib/themeColor";
import {
  buildPurchaseHistoryRows,
  purchasePriceStats,
  purchaseTrend,
  type PurchaseHistoryRow,
} from "@/lib/purchaseHistory";
import {
  cn,
  download,
  formatCurrency,
  formatDateTime,
  formatQuantity,
} from "@/lib/utils";
import type { PurchaseOrder } from "@/types";
import { itemMatchesQuery } from "@/lib/itemSearch";

type SortKey = "date" | "quantity" | "price" | "total";
type DetailMode =
  | { kind: "purchase"; id: string }
  | { kind: "item"; id: string }
  | null;

const paymentTone: Record<string, string> = {
  paid: "bg-success/10 text-success border-success/30",
  partial: "bg-warning/10 text-warning-ink border-warning/30",
  unpaid: "bg-danger/10 text-danger border-danger/30",
};

function csvCell(value: unknown): string {
  const text = String(value ?? "");
  return `"${text.replace(/"/g, '""')}"`;
}

function movementLabel(row: PurchaseHistoryRow): string {
  if (row.receivingStatus === "received") return "Received";
  if (row.receivingStatus === "partial") return "Partially received";
  if (row.receivingStatus === "cancelled") return "Cancelled";
  return "Ordered";
}

export default function PurchaseHistory() {
  const { can } = useAuth();
  const canView = can("po.history") || can("po.view") || can("inventory.view") || can("settings.manage");
  const canExport = can("reports.export") || can("settings.manage");
  const {
    data: purchaseOrders = [],
    isLoading: purchasesLoading,
    isError: purchasesError,
    error: purchasesQueryError,
    refetch,
  } = usePurchaseOrders();
  const { data: items = [] } = useItems();
  const { data: conversions = [] } = useUnitConversions();
  const { data: uoms = [] } = useUoms();
  const { data: settings } = useShopSettings();

  const [query, setQuery] = useState("");
  const [itemFilter, setItemFilter] = useState("");
  const [supplierFilter, setSupplierFilter] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [paymentFilter, setPaymentFilter] = useState("");
  const [referenceFilter, setReferenceFilter] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [minPrice, setMinPrice] = useState<number | string>("");
  const [maxPrice, setMaxPrice] = useState<number | string>("");
  const [sort, setSort] = useState<SortKey>("date");
  const [descending, setDescending] = useState(true);
  const [showFilters, setShowFilters] = useState(false);
  const [alertThreshold, setAlertThreshold] = useState(10);
  const [detail, setDetail] = useState<DetailMode>(null);
  // The register switches at the same breakpoint as before (lg), but renders
  // only one DOM tree instead of both a hidden table and a hidden card list.
  const isCompactRegister = useMediaQuery("(max-width: 1023px)");

  const rows = useMemo(
    () => buildPurchaseHistoryRows(purchaseOrders, items, conversions, uoms),
    [purchaseOrders, items, conversions, uoms],
  );
  const itemById = useMemo(
    () => new Map(items.map((item) => [item.id, item])),
    [items],
  );
  const suppliers = useMemo(
    () => [...new Set(rows.map((row) => row.supplier))].sort(),
    [rows],
  );
  const categories = useMemo(
    () => [...new Set(rows.map((row) => row.category))].sort(),
    [rows],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const min = Number(minPrice || 0);
    const max = Number(maxPrice || 0);
    return rows
      .filter((row) => {
        const day = row.purchaseDate.slice(0, 10);
        if (from && day < from) return false;
        if (to && day > to) return false;
        // One item search for the whole register: the row's snapshot name
        // plus the item's current name, SKU, barcode and category, so a
        // renamed item is still found by its old line name and vice versa.
        if (
          q &&
          !itemMatchesQuery(
            itemById.get(row.itemId),
            q,
            `${row.itemName} ${row.supplier} ${row.reference} ${row.category}`,
          )
        ) {
          return false;
        }
        if (itemFilter && row.itemId !== itemFilter) return false;
        if (supplierFilter && row.supplier !== supplierFilter) return false;
        if (categoryFilter && row.category !== categoryFilter) return false;
        if (paymentFilter && row.paymentStatus !== paymentFilter) return false;
        if (referenceFilter && !row.reference.toLowerCase().includes(referenceFilter.toLowerCase())) {
          return false;
        }
        if (min > 0 && row.unitPrice < min) return false;
        if (max > 0 && row.unitPrice > max) return false;
        return true;
      })
      .sort((a, b) => {
        const left =
          sort === "quantity"
            ? a.baseQty
            : sort === "price"
            ? a.normalizedUnitPrice
            : sort === "total"
            ? a.totalCost
            : new Date(a.purchaseDate).getTime();
        const right =
          sort === "quantity"
            ? b.baseQty
            : sort === "price"
            ? b.normalizedUnitPrice
            : sort === "total"
            ? b.totalCost
            : new Date(b.purchaseDate).getTime();
        return (left - right) * (descending ? -1 : 1);
      });
  }, [
    rows,
    itemById,
    query,
    itemFilter,
    supplierFilter,
    categoryFilter,
    paymentFilter,
    referenceFilter,
    from,
    to,
    minPrice,
    maxPrice,
    sort,
    descending,
  ]);

  const analytics = useMemo(() => {
    const byPurchase = new Map<string, number>();
    const bySupplier = new Map<string, number>();
    const byCategory = new Map<string, number>();
    const byItem = new Map<string, { label: string; total: number; count: number }>();
    const byMonth = new Map<string, number>();
    let quantity = 0;
    let outstanding = 0;
    for (const row of filtered) {
      quantity += row.baseQty;
      byPurchase.set(row.purchaseId, (byPurchase.get(row.purchaseId) || 0) + row.totalCost);
      bySupplier.set(row.supplier, (bySupplier.get(row.supplier) || 0) + row.totalCost);
      byCategory.set(row.category, (byCategory.get(row.category) || 0) + row.totalCost);
      const current = byItem.get(row.itemId) || { label: row.itemName, total: 0, count: 0 };
      current.total += row.totalCost;
      current.count += 1;
      byItem.set(row.itemId, current);
      const month = row.purchaseDate.slice(0, 7);
      byMonth.set(month, (byMonth.get(month) || 0) + row.totalCost);
    }
    const purchaseIds = new Set(filtered.map((row) => row.purchaseId));
    for (const id of purchaseIds) {
      const po = purchaseOrders.find((candidate) => candidate.id === id);
      if (po) outstanding += Math.max(0, po.total - Number(po.amountPaid || 0));
    }
    return {
      expenditure: [...byPurchase.values()].reduce((sum, value) => sum + value, 0),
      quantity,
      transactionCount: purchaseIds.size,
      supplierCount: new Set(filtered.map((row) => row.supplier)).size,
      averageTransaction:
        purchaseIds.size > 0
          ? [...byPurchase.values()].reduce((sum, value) => sum + value, 0) / purchaseIds.size
          : 0,
      outstanding,
      suppliers: [...bySupplier.entries()]
        .map(([label, value]) => ({ label, value }))
        .sort((a, b) => b.value - a.value),
      categories: [...byCategory.entries()]
        .map(([label, value]) => ({ label, value }))
        .sort((a, b) => b.value - a.value),
      items: [...byItem.values()]
        .map((value) => ({ label: value.label, value: value.total }))
        .sort((a, b) => b.value - a.value),
      frequency: [...byItem.values()]
        .map((value) => ({ label: value.label, value: value.count }))
        .sort((a, b) => b.value - a.value),
      trend: [...byMonth.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([label, value]) => ({ label, value })),
    };
  }, [filtered, purchaseOrders]);

  const priceAlerts = useMemo(() => {
    const itemIds = [...new Set(filtered.map((row) => row.itemId))];
    return itemIds
      .map((itemId) => {
        const stats = purchasePriceStats(filtered, itemId);
        const item = items.find((candidate) => candidate.id === itemId);
        return { itemId, item, stats };
      })
      .filter(
        (entry): entry is typeof entry & { stats: NonNullable<typeof entry.stats> } =>
          !!entry.stats &&
          entry.stats.change !== null &&
          Math.abs(entry.stats.change) >= alertThreshold,
      )
      .sort(
        (a, b) =>
          Math.abs(b.stats.change ?? 0) - Math.abs(a.stats.change ?? 0),
      );
  }, [filtered, items, alertThreshold]);

  const resetFilters = () => {
    setQuery("");
    setItemFilter("");
    setSupplierFilter("");
    setCategoryFilter("");
    setPaymentFilter("");
    setReferenceFilter("");
    setMinPrice("");
    setMaxPrice("");
    setFrom("");
    setTo("");
  };

  const exportCsv = () => {
    const header = [
      "Purchase date",
      "Reference",
      "Item",
      "Category",
      "Supplier",
      "Purchase quantity",
      "Purchase UOM",
      "Base quantity",
      "Base UOM",
      "Unit price",
      "Base unit price",
      "Total cost",
      "Payment status",
      "Amount paid",
      "Outstanding",
      "Receiving status",
      "Receiving user",
    ];
    const body = filtered.map((row) =>
      [
        row.purchaseDate,
        row.reference,
        row.itemName,
        row.category,
        row.supplier,
        row.purchaseQty,
        row.purchaseUom,
        row.baseQty,
        row.baseUom,
        row.unitPrice,
        row.normalizedUnitPrice,
        row.totalCost,
        row.paymentStatus,
        row.amountPaid,
        row.outstanding,
        movementLabel(row),
        row.receivingUser,
      ]
        .map(csvCell)
        .join(","),
    );
    download(
      "purchase-history.csv",
      [header.map(csvCell).join(","), ...body].join("\n"),
      "text/csv;charset=utf-8",
    );
  };

  if (!canView) {
    return (
      <div className="p-4 md:p-6">
        <div className="paper-card mx-auto max-w-xl p-8 text-center">
          <History className="mx-auto h-8 w-8 text-ink-mute" />
          <h1 className="mt-3 font-display text-lg font-bold">Purchase history access required</h1>
          <p className="mt-1 text-sm text-ink-mute">
            Ask an administrator for purchase-order access.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3 p-3 pb-6 md:space-y-4 md:p-6">
      <header className="paper-card flex flex-col gap-3 p-3 md:flex-row md:items-center md:justify-between md:p-4">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-cyan-reg/40 bg-cyan-reg/10 text-cyan-reg">
            <History className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">
              Procurement
            </div>
            <h1 className="font-display text-base font-bold md:text-xl">Purchase History</h1>
            <p className="mt-0.5 text-[11px] text-ink-mute md:text-sm">
              Search every purchase order, receipt quantity and normalized cost.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {canExport && (
            <>
              <button type="button" className="btn btn-outline btn-sm min-h-11 md:min-h-8" onClick={exportCsv}>
                <Download className="h-3.5 w-3.5" /> CSV / Excel
              </button>
              <button type="button" className="btn btn-outline btn-sm min-h-11 md:min-h-8" onClick={() => window.print()}>
                <Printer className="h-3.5 w-3.5" /> Print
              </button>
            </>
          )}
          <button type="button" className="btn btn-ghost btn-sm min-h-11 md:min-h-8" onClick={() => void refetch()}>
            <ExternalLink className="h-3.5 w-3.5" /> Refresh
          </button>
        </div>
      </header>

      <section className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <StatCard label="Expenditure" value={formatCurrency(analytics.expenditure, settings?.currency)} fill="cyan" />
        <StatCard label="Base quantity" value={formatQuantity(analytics.quantity)} />
        <StatCard label="Transactions" value={String(analytics.transactionCount)} />
        <StatCard label="Suppliers" value={String(analytics.supplierCount)} />
        <StatCard label="Avg transaction" value={formatCurrency(analytics.averageTransaction, settings?.currency)} />
        <StatCard label="Outstanding" value={formatCurrency(analytics.outstanding, settings?.currency)} fill="danger" />
      </section>

      <section className="paper-card p-3 md:p-4">
        <div className="flex items-center justify-between gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-mute" />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search item name or SKU, supplier, reference or category"
              aria-label="Search purchase history"
              className="input input-sm min-h-11 pl-8 md:min-h-8"
            />
          </div>
          <button
            type="button"
            className={cn("btn btn-outline btn-sm min-h-11 md:min-h-8", showFilters && "bg-brand/10")}
            onClick={() => setShowFilters((open) => !open)}
            aria-expanded={showFilters}
          >
            <CalendarDays className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Filters</span>
            <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", showFilters && "rotate-180")} />
          </button>
        </div>
        {showFilters && (
          <div className="mt-3 grid gap-2 border-t border-line/60 pt-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              From
              <input type="date" value={from} onChange={(event) => setFrom(event.target.value)} className="input h-10 text-xs md:h-8" />
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              To
              <input type="date" value={to} onChange={(event) => setTo(event.target.value)} className="input h-10 text-xs md:h-8" />
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              Item
              <select value={itemFilter} onChange={(event) => setItemFilter(event.target.value)} className="input h-10 text-xs md:h-8">
                <option value="">All items</option>
                {[...new Map(rows.map((row) => [row.itemId, row.itemName])).entries()]
                  .sort((a, b) => a[1].localeCompare(b[1]))
                  .map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                      {itemById.get(id)?.sku ? ` · ${itemById.get(id)?.sku}` : ""}
                    </option>
                  ))}
              </select>
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              Supplier
              <select value={supplierFilter} onChange={(event) => setSupplierFilter(event.target.value)} className="input h-10 text-xs md:h-8">
                <option value="">All suppliers</option>
                {suppliers.map((supplier) => <option key={supplier} value={supplier}>{supplier}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              Category
              <select value={categoryFilter} onChange={(event) => setCategoryFilter(event.target.value)} className="input h-10 text-xs md:h-8">
                <option value="">All categories</option>
                {categories.map((category) => <option key={category} value={category}>{category}</option>)}
              </select>
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              Payment
              <select value={paymentFilter} onChange={(event) => setPaymentFilter(event.target.value)} className="input h-10 text-xs md:h-8">
                <option value="">All payment states</option>
                <option value="unpaid">Unpaid</option>
                <option value="partial">Partial</option>
                <option value="paid">Paid</option>
              </select>
            </label>
            <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
              Reference
              <input value={referenceFilter} onChange={(event) => setReferenceFilter(event.target.value)} className="input h-10 text-xs md:h-8" placeholder="PO-…" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
                Min price
                <input type="number" min="0" value={minPrice} onChange={(event) => setMinPrice(event.target.value)} className="input h-10 text-xs md:h-8" />
              </label>
              <label className="grid gap-1 text-[10px] font-semibold uppercase tracking-wide text-ink-mute">
                Max price
                <input type="number" min="0" value={maxPrice} onChange={(event) => setMaxPrice(event.target.value)} className="input h-10 text-xs md:h-8" />
              </label>
            </div>
            <div className="flex items-end">
              <button type="button" className="btn btn-ghost btn-sm min-h-10" onClick={resetFilters}>Clear filters</button>
            </div>
          </div>
        )}
      </section>

      {purchasesLoading ? (
        <div className="paper-card p-8 text-center text-sm text-ink-mute">Loading purchase history…</div>
      ) : purchasesError ? (
        <QueryErrorState error={purchasesQueryError} onRetry={() => void refetch()} title="Purchase history could not be loaded" />
      ) : (
        <>
          <section className="grid gap-3 xl:grid-cols-3">
            <div className="paper-card min-w-0 p-3 md:p-4 xl:col-span-2">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">Purchase overview</div>
                  <h2 className="font-display text-base font-bold">Expenditure over time</h2>
                </div>
                <LineChartIcon className="h-4 w-4 text-cyan-reg" />
              </div>
              <LineChart
                data={analytics.trend}
                height={130}
                color={themeColor("--reg-cyan", "#0891b2")}
                formatValue={(value) => formatCurrency(value, settings?.currency)}
              />
            </div>
            <div className="paper-card min-w-0 p-3 md:p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">Supplier analytics</div>
                  <h2 className="font-display text-base font-bold">Spend by supplier</h2>
                </div>
                <BarChart3 className="h-4 w-4 text-cyan-reg" />
              </div>
              <BarChart data={analytics.suppliers.slice(0, 6)} maxRows={6} formatValue={(value) => formatCurrency(value, settings?.currency)} color={themeColor("--reg-cyan", "#0891b2")} />
            </div>
          </section>

          <section className="grid gap-3 lg:grid-cols-2">
            <div className="paper-card min-w-0 p-3 md:p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold">Top items by expenditure</h2>
                <TrendingUp className="h-4 w-4 text-warning-ink" />
              </div>
              <BarChart data={analytics.items.slice(0, 10)} maxRows={10} formatValue={(value) => formatCurrency(value, settings?.currency)} color={themeColor("--warning", "#f59e0b")} />
            </div>
            <div className="paper-card min-w-0 p-3 md:p-4">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h2 className="font-display text-base font-bold">Purchase frequency</h2>
                <PackageCheck className="h-4 w-4 text-success" />
              </div>
              <BarChart data={analytics.frequency.slice(0, 10)} maxRows={10} formatValue={(value) => `${value} purchase${value === 1 ? "" : "s"}`} color={themeColor("--success", "#16a34a")} />
            </div>
          </section>

          <section className="paper-card overflow-hidden">
            <div className="flex flex-col gap-2 border-b border-line/60 p-3 md:flex-row md:items-center md:justify-between md:p-4">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">Price intelligence</div>
                <h2 className="font-display text-base font-bold">Significant purchase price changes</h2>
              </div>
              <label className="flex items-center gap-2 text-[10px] text-ink-mute">
                Alert threshold
                <input type="number" min="1" max="100" value={alertThreshold} onChange={(event) => setAlertThreshold(Number(event.target.value) || 1)} className="input h-9 w-20 text-right text-xs" />
                %
              </label>
            </div>
            {priceAlerts.length === 0 ? (
              <div className="p-5 text-center text-xs text-ink-mute">No item has crossed the selected threshold in this range.</div>
            ) : (
              <div className="divide-y divide-line">
                {priceAlerts.slice(0, 8).map(({ item, stats }) => (
                  <button
                    type="button"
                    key={item?.id}
                    className="flex min-h-10 w-full items-center justify-between gap-3 px-3 py-2 text-left hover:bg-paper/50 md:px-4"
                    onClick={() => item && setDetail({ kind: "item", id: item.id })}
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-semibold">{item?.name}</span>
                      <span className="block text-[10px] text-ink-mute">
                        {formatCurrency(stats.previous || 0, settings?.currency)} → {formatCurrency(stats.latest, settings?.currency)} per {item?.baseUnit}
                      </span>
                    </span>
                    <span className={cn("num flex shrink-0 items-center gap-1 text-xs font-bold", stats.change && stats.change > 0 ? "text-danger" : "text-success")}>
                      {stats.change && stats.change > 0 ? <TrendingUp className="h-3.5 w-3.5" /> : <TrendingDown className="h-3.5 w-3.5" />}
                      {stats.change?.toFixed(1)}%
                    </span>
                  </button>
                ))}
              </div>
            )}
          </section>

          <section className="paper-card overflow-hidden">
            <div className="flex flex-col gap-2 border-b border-line/60 p-3 md:flex-row md:items-center md:justify-between md:p-4">
              <div>
                <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">Purchase register</div>
                <h2 className="font-display text-base font-bold">{filtered.length} line items</h2>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-[10px] text-ink-mute" htmlFor="purchase-sort">Sort</label>
                <select id="purchase-sort" value={sort} onChange={(event) => setSort(event.target.value as SortKey)} className="input h-9 text-xs">
                  <option value="date">Purchase date</option>
                  <option value="quantity">Quantity</option>
                  <option value="price">Unit price</option>
                  <option value="total">Total cost</option>
                </select>
                <button type="button" className="btn btn-ghost btn-sm h-9 w-9 p-0" onClick={() => setDescending((value) => !value)} aria-label={descending ? "Descending sort" : "Ascending sort"} title="Reverse sort">
                  <ChevronDown className={cn("h-4 w-4 transition-transform", !descending && "rotate-180")} />
                </button>
              </div>
            </div>
            {isCompactRegister ? (
              <div className="divide-y divide-line">
                {filtered.map((row) => (
                  <div key={row.id} className="px-3 py-1.5">
                    <PurchaseRowMobile row={row} currency={settings?.currency} onOpen={() => setDetail({ kind: "purchase", id: row.purchaseId })} onItem={() => setDetail({ kind: "item", id: row.itemId })} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="overflow-auto">
                <table className="w-full min-w-[1050px] text-[11px]">
                  <thead className="table-head-solid text-[9px] uppercase tracking-[0.12em] text-ink-mute">
                    <tr>
                      <th className="px-3 py-1.5 text-left">Date / reference</th>
                      <th className="px-3 py-1.5 text-left">Item / supplier</th>
                      <th className="px-3 py-1.5 text-right">Purchased</th>
                      <th className="px-3 py-1.5 text-right">Base qty</th>
                      <th className="px-3 py-1.5 text-right">Unit price</th>
                      <th className="px-3 py-1.5 text-right">Total</th>
                      <th className="px-3 py-1.5 text-left">Payment / receiving</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {filtered.map((row) => <PurchaseRow key={row.id} row={row} currency={settings?.currency} onOpen={() => setDetail({ kind: "purchase", id: row.purchaseId })} onItem={() => setDetail({ kind: "item", id: row.itemId })} />)}
                  </tbody>
                </table>
              </div>
            )}
            {filtered.length === 0 && <div className="p-8 text-center text-xs text-ink-mute">No purchases match these filters.</div>}
          </section>
        </>
      )}

      {detail && (
        <PurchaseDetail
          detail={detail}
          rows={rows}
          purchaseOrders={purchaseOrders}
          currency={settings?.currency}
          onClose={() => setDetail(null)}
        />
      )}
    </div>
  );
}

function PurchaseRow({
  row,
  currency,
  onOpen,
  onItem,
}: {
  row: PurchaseHistoryRow;
  currency?: string;
  onOpen: () => void;
  onItem: () => void;
}) {
  return (
    // One-line ledger row: the item name is the reading anchor at 13-14px,
    // everything else is compact. Full values stay in `title`, and the row is
    // keyboard-openable (Enter/Space) instead of click-only.
    <tr
      tabIndex={0}
      className="cursor-pointer hover:bg-paper/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand"
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      title={`${row.reference} · ${row.itemName} · ${formatQuantity(row.baseQty)} ${row.baseUom} · ${formatCurrency(row.totalCost, currency)}`}
    >
      <td className="px-3 py-1 align-middle">
        <div className="num whitespace-nowrap text-[11px] leading-tight">{formatDateTime(row.purchaseDate)}</div>
        <div className="truncate text-[9.5px] leading-tight text-ink-mute">{row.reference}</div>
      </td>
      <td className="min-w-[200px] px-3 py-1 align-middle">
        <button
          type="button"
          className="block max-w-full truncate text-left text-[13px] font-semibold leading-tight hover:underline md:text-sm"
          title={row.itemName}
          onClick={(event) => { event.stopPropagation(); onItem(); }}
        >
          {row.itemName}
        </button>
        <div className="truncate text-[9.5px] leading-tight text-ink-mute" title={`${row.category} · ${row.supplier}`}>
          {row.category} · {row.supplier}
        </div>
      </td>
      <td className="whitespace-nowrap px-3 py-1 text-right align-middle num text-[11px] leading-tight">
        {formatQuantity(row.purchaseQty)} {row.purchaseUom}
      </td>
      <td className="whitespace-nowrap px-3 py-1 text-right align-middle num text-[11px] leading-tight">
        {formatQuantity(row.baseQty)} {row.baseUom}
      </td>
      <td className="whitespace-nowrap px-3 py-1 text-right align-middle num text-[11px] leading-tight">
        <div>{formatCurrency(row.unitPrice, currency)}</div>
        <div className="text-[9.5px] text-ink-mute">{formatCurrency(row.normalizedUnitPrice, currency)} / {row.baseUom}</div>
      </td>
      <td className="whitespace-nowrap px-3 py-1 text-right align-middle num text-[11px] font-semibold leading-tight">
        {formatCurrency(row.totalCost, currency)}
      </td>
      <td className="px-3 py-1 align-middle">
        <div className="flex items-center gap-1.5">
          <span className={cn("chip border px-1.5 py-0 text-[9px] leading-none", paymentTone[row.paymentStatus] || "border-line bg-ink/5 text-ink-soft")}>
            {row.paymentStatus}
          </span>
          <span className="truncate num text-[9.5px] text-ink-mute" title={`Paid ${formatCurrency(row.amountPaid, currency)} · Due ${formatCurrency(row.outstanding, currency)}`}>
            Due {formatCurrency(row.outstanding, currency)}
          </span>
        </div>
        <div className="mt-0.5 truncate text-[9.5px] leading-tight text-ink-mute" title={[movementLabel(row), row.paymentMethod, row.receivingUser].filter(Boolean).join(" · ")}>
          {[movementLabel(row), row.paymentMethod, row.receivingUser].filter(Boolean).join(" · ")}
        </div>
      </td>
    </tr>
  );
}

function PurchaseRowMobile({
  row,
  currency,
  onOpen,
  onItem,
}: {
  row: PurchaseHistoryRow;
  currency?: string;
  onOpen: () => void;
  onItem: () => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      className="flex w-full items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
      title={`${row.reference} · ${formatDateTime(row.purchaseDate)} · ${row.supplier} · ${formatQuantity(row.purchaseQty)} ${row.purchaseUom} → ${formatQuantity(row.baseQty)} ${row.baseUom} · Due ${formatCurrency(row.outstanding, currency)}`}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
    >
      <button
        type="button"
        className="min-w-0 flex-1 truncate text-left text-sm font-semibold"
        onClick={(event) => { event.stopPropagation(); onItem(); }}
      >
        {row.itemName}
      </button>
      <span className={cn("chip shrink-0 border px-1.5 py-0 text-[10px] leading-none", paymentTone[row.paymentStatus] || "border-line bg-ink/5 text-ink-soft")}>
        {row.paymentStatus}
      </span>
      <span className="shrink-0 num text-[13px] font-bold">{formatCurrency(row.totalCost, currency)}</span>
    </div>
  );
}

function PurchaseDetail({
  detail,
  rows,
  purchaseOrders,
  currency,
  onClose,
}: {
  detail: Exclude<DetailMode, null>;
  rows: PurchaseHistoryRow[];
  purchaseOrders: PurchaseOrder[];
  currency?: string;
  onClose: () => void;
}) {
  const panelRef = useDialogA11y<HTMLDivElement>(onClose);
  const itemMode = detail.kind === "item";
  const { data: movements = [], isLoading: movementsLoading } = useStockMovements(
    200,
    undefined,
    !itemMode,
  );
  const selectedRows = rows.filter((row) =>
    itemMode ? row.itemId === detail.id : row.purchaseId === detail.id,
  );
  const purchase = purchaseOrders.find((po) => po.id === detail.id);
  const first = selectedRows[0];
  const stats = first ? purchasePriceStats(rows, first.itemId) : null;
  const trend = first ? purchaseTrend(rows, first.itemId) : [];
  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-ink/40 p-0 md:items-center md:p-4">
      <div ref={panelRef} role="dialog" aria-modal="true" aria-labelledby="purchase-detail-title" tabIndex={-1} className="paper-card flex max-h-[92dvh] w-full max-w-3xl flex-col overflow-hidden">
        <header className="flex shrink-0 items-start justify-between gap-3 border-b border-line/60 p-3 md:p-5">
          <div className="min-w-0">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-ink-mute">{itemMode ? "Item purchase history" : "Purchase detail"}</div>
            <h2 id="purchase-detail-title" className="truncate font-display text-base font-bold md:text-xl">
              {itemMode ? first?.itemName : `${purchase?.number || first?.reference || "Purchase"} · ${purchase?.vendor || first?.supplier || ""}`}
            </h2>
            {!itemMode && purchase && <p className="mt-0.5 text-xs text-ink-mute">{formatDateTime(purchase.createdAt)} · Raised by {purchase.createdByName}</p>}
          </div>
          <button type="button" className="btn btn-ghost tap-target h-9 w-9 p-0" onClick={onClose} aria-label="Close purchase detail" title="Close"><X className="h-4 w-4" /></button>
        </header>
        <div className="overflow-auto p-3 md:p-5">
          {itemMode && stats && (
            <>
              <div className="grid grid-cols-2 gap-2 md:grid-cols-5">
                <StatCard label="Average / base" value={formatCurrency(stats.average, currency)} />
                <StatCard label="Latest / base" value={formatCurrency(stats.latest, currency)} />
                <StatCard label="Lowest" value={formatCurrency(stats.lowest, currency)} />
                <StatCard label="Highest" value={formatCurrency(stats.highest, currency)} />
                <StatCard label="Change" value={stats.change === null ? "—" : `${stats.change.toFixed(1)}%`} tone={stats.change && stats.change > 0 ? "danger" : "success"} />
              </div>
              <div className="paper-card mt-3 p-3">
                <div className="mb-2 flex items-center justify-between"><span className="text-xs font-semibold">Normalized price trend</span><LineChartIcon className="h-4 w-4 text-cyan-reg" /></div>
                <LineChart data={trend} height={120} color={themeColor("--reg-cyan", "#0891b2")} formatValue={(value) => formatCurrency(value, currency)} />
              </div>
            </>
          )}
          <div className="mt-3 overflow-hidden rounded-md border border-line/60">
            <div className="divide-y divide-line">
              {selectedRows.map((row) => (
                <div key={row.id} className="grid gap-1 p-2 text-[11px] md:grid-cols-[minmax(0,1fr)_auto_auto_auto] md:items-center md:gap-3">
                  <div className="min-w-0"><div className="truncate text-[12px] font-semibold">{row.itemName}</div><div className="text-ink-mute">{row.category} · {row.supplier} · {row.reference}</div></div>
                  <span className="num">{formatQuantity(row.purchaseQty)} {row.purchaseUom}</span>
                  <span className="num">{formatQuantity(row.baseQty)} {row.baseUom}</span>
                  <span className="num text-right">{formatCurrency(row.normalizedUnitPrice, currency)} / {row.baseUom}</span>
                </div>
              ))}
            </div>
          </div>
          {!itemMode && purchase && (
            <div className="mt-3 grid gap-2 text-xs sm:grid-cols-2">
              <div className="paper-card p-3"><span className="text-ink-mute">Payment</span><strong className="ml-1">{purchase.paymentStatus || "unpaid"} · {purchase.paymentMethod || "Not recorded"}</strong></div>
              <div className="paper-card p-3"><span className="text-ink-mute">Supplier balance</span><strong className="ml-1">{formatCurrency(Math.max(0, purchase.total - Number(purchase.amountPaid || 0)), currency)}</strong></div>
              <div className="paper-card p-3"><span className="text-ink-mute">Receiving</span><strong className="ml-1">{purchase.receivedByName || (purchase.receivedAt ? "Name not recorded" : "Not received")}</strong></div>
              {purchase.notes && <div className="paper-card p-3 sm:col-span-2"><span className="text-ink-mute">Notes</span><div className="mt-1 whitespace-pre-wrap">{purchase.notes}</div></div>}
            </div>
          )}
          {!itemMode && (
            <div className="paper-card mt-3 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold">Linked stock movements</span>
                <span className="text-[10px] text-ink-mute">
                  {movementsLoading
                    ? "Loading…"
                    : movements.filter(
                        (movement) =>
                          movement.sourceType === "po_receipt" &&
                          movement.sourceId?.startsWith(`${detail.id}:`),
                      ).length}
                </span>
              </div>
              {!movementsLoading &&
                movements
                  .filter(
                    (movement) =>
                      movement.sourceType === "po_receipt" &&
                      movement.sourceId?.startsWith(`${detail.id}:`),
                  )
                  .slice(0, 8)
                  .map((movement) => (
                    <div key={movement.id} className="mt-1 flex justify-between gap-2 text-[10px] text-ink-mute">
                      <span>{formatDateTime(movement.occurredAt)} · {movement.sourceId}</span>
                      <span className="num">{movement.qtyBase > 0 ? "+" : ""}{formatQuantity(movement.qtyBase)}</span>
                    </div>
                  ))}
              {!movementsLoading &&
                movements.every(
                  (movement) =>
                    movement.sourceType !== "po_receipt" ||
                    !movement.sourceId?.startsWith(`${detail.id}:`),
                ) && (
                  <div className="mt-1 text-[10px] text-ink-mute">
                    No recent receipt movement is visible in the loaded ledger window.
                  </div>
                )}
            </div>
          )}
        </div>
        <footer className="flex shrink-0 justify-end border-t border-line/60 p-3"><button type="button" className="btn btn-primary" onClick={onClose}>Close</button></footer>
      </div>
    </div>
  );
}
