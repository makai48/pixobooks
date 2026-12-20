import { useMemo, useState, useEffect, useCallback } from "react";
import {
  ClipboardList, Download, Plus, Printer, Upload,
  X, ChevronLeft, ChevronRight, ChevronDown, Edit3, SlidersHorizontal, History, Search,
} from "lucide-react";
import { toast } from "sonner";
import { useItems } from "@/hooks/useItems";
import { useSales } from "@/hooks/useSales";
import { usePurchaseOrders } from "@/hooks/usePurchaseOrders";
import {
  useStockAdjustments,
  useCreateStockAdjustment,
} from "@/hooks/useStockAdjustments";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useAuth } from "@/hooks/useAuth";
import { cn, download, formatCurrency, formatDate, formatMoney, localISODate, todayISO, toErrorMessage, formatQuantity } from "@/lib/utils";
import { formatMonthByPreference } from "@/lib/dateFormat";
import {
  buildWorksheetRows,
  parseCsv,
  planWorksheetUpload,
  worksheetToCsv,
  type WorksheetItem,
} from "@/lib/stockWorksheet";
import PrintablePortal from "@/components/features/receipts/PrintablePortal";import GlassDatePicker from "@/components/ui/GlassDatePicker";
import GlassSelect from "@/components/ui/GlassSelect";
import StatCard from "@/components/ui/StatCard";
import { resolveActor } from "@/lib/actor";
import { useUoms } from "@/hooks/useUoms";
import { useUnitConversions } from "@/hooks/useUnitConversions";
import { useStockLedgerActivation, useStockMovements } from "@/hooks/useStockMovements";
import { stockDeltasForLines } from "@/lib/pos";
import { reconcileItem } from "@/lib/stockReconcile";
import { validateTransactionQty } from "@/lib/uom";
import { tracksStock } from "@/lib/itemKind";
import { itemMatchesQuery } from "@/lib/itemSearch";
import type { Item, StockAdjustment, StockMovementSourceType } from "@/types";
import { MONTH_NAMES } from "@/types";

const MOVEMENT_LABEL: Record<StockMovementSourceType, string> = {
  sale: "SALE",
  sale_void: "VOID",
  po_receipt: "RECEIPT",
  po_return: "RETURN",
  adjustment: "ADJUST",
  stocktake: "COUNT",
  opening: "OPEN",
  uom_transfer: "UOM",
};

const MOVEMENT_TONE: Record<StockMovementSourceType, string> = {
  sale: "bg-cyan-reg/10 text-cyan-reg border-cyan-reg/30",
  sale_void: "bg-danger/10 text-danger border-danger/30",
  po_receipt: "bg-success/10 text-success border-success/30",
  po_return: "bg-warning/10 text-warning-ink border-warning/30",
  adjustment: "bg-yellow-reg/10 text-yellow-reg border-yellow-reg/30",
  stocktake: "bg-magenta-reg/10 text-magenta-reg border-magenta-reg/30",
  opening: "bg-ink/5 text-ink-soft border-line",
  uom_transfer: "bg-brand/10 text-ink border-brand/30",
};

/**
 * Stock Taking &amp; Analysis
 * ------------------------
 * Period-scoped movement analysis using ONLY existing inventory /
 * sales / PO / adjustment data \u2014 no parallel stock system. Opening
 * stock is reverse-computed from the current items.stock snapshot
 * plus movements between the period start and now. Closing stock is
 * computed the same way from the period end.
 *
 * Movements considered:
 *   \u2022 Sales lines (decrement)
 *   \u2022 PO received (increment) using receivedQty when present
 *   \u2022 stock_adjustments ledger (\u00b1)
 *
 * Excel &amp; CSV exports use the CSV format \u2014 Excel opens .csv
 * natively as a spreadsheet on all platforms.
 */
export default function StockTaking() {
  const { profile, user, can, canViewCosts } = useAuth();
  const actor = useMemo(() => resolveActor(profile, user), [profile, user]);
  const { data: items = [], isLoading: itemsLoading } = useItems();
  const { data: sales = [] } = useSales(0);
  const { data: conversions = [] } = useUnitConversions();
  const { data: uoms = [] } = useUoms();
  // Complete paged ledger: reconciliation must not silently switch to
  // document maths after an arbitrary 20,000-row ceiling.
  const { data: movements = [] } = useStockMovements(0);
  const { data: ledgerActivatedAt } = useStockLedgerActivation();
  const recentMovements = useMemo(() => movements.slice(0, 200), [movements]);
  const itemNameById = useMemo(() => new Map(items.map((i) => [i.id, i.name])), [items]);
  const { data: pos = [] } = usePurchaseOrders();
  const { data: settings } = useShopSettings();

  const [now] = useState(() => new Date());
  const [year, setYear] = useState(now.getFullYear());
  const [month, setMonth] = useState(now.getMonth());
  const [rangeMode, setRangeMode] = useState<"month" | "custom">("month");
  // Mobile filter drawer: period + category filters collapse by default
  // so the table gets maximum room. Desktop always shows everything.
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [customFrom, setCustomFrom] = useState(todayISO());
  const [customTo, setCustomTo] = useState(todayISO());
  const [itemQuery, setItemQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("All");
  const [typeFilter, setTypeFilter] = useState<string>("All");
  const [supplierFilter, setSupplierFilter] = useState<string>("All");
  const [movementsOpen, setMovementsOpen] = useState(false);
  const [adjustItem, setAdjustItem] = useState<Item | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [printSheet, setPrintSheet] = useState(false);
  const closePrint = useCallback(() => setPrintSheet(false), []);

  const from =
    rangeMode === "custom"
      ? customFrom
      : new Date(year, month, 1).toISOString().slice(0, 10);
  const to =
    rangeMode === "custom"
      ? customTo
      : new Date(year, month + 1, 0).toISOString().slice(0, 10);

  const { data: adjustments = [] } = useStockAdjustments(from, to);
  const { data: allAdjustments = [] } = useStockAdjustments(); // used for opening/closing reverse-compute

  const years = useMemo(() => {
    const y: number[] = [];
    for (let i = now.getFullYear() - 5; i <= now.getFullYear() + 1; i++) y.push(i);
    return y;
  }, [now]);

  // Counting (sheet, print, summary) and applying counted quantities to stock
  // are separate rights; the inventory umbrellas remain accepted.
  const canCount =
    can("stocktake.count") || can("inventory.adjust") || can("inventory.edit");
  const canAdjust = can("stocktake.apply") || can("inventory.adjust");

  const categories = useMemo(
    () => Array.from(new Set(items.map((i) => i.category))).sort(),
    [items]
  );

  const stocked = useMemo(
    () => items.filter((i) => tracksStock(i)),
    [items]
  );

  /** Every supplier named on a stocked item, so the filter can only offer
   *  values that can match something. */
  const supplierOptions = useMemo(() => {
    const names = new Set<string>();
    for (const i of stocked) {
      for (const s of i.suppliers || []) if (s.name) names.add(s.name);
      if (i.preferredSupplierName) names.add(i.preferredSupplierName);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [stocked]);

  /** Movements per item within the period, computed once. */
  const perItem = useMemo(() => {
    type Row = {
      item: Item;
      sold: number;
      received: number;
      soldValue: number;
      receivedValue: number;
      adjustPositive: number;
      adjustNegative: number;
      opening: number;
      closing: number;
    };

    const map = new Map<string, Row>();
    for (const it of stocked) {
      map.set(it.id, {
        item: it,
        sold: 0,
        received: 0,
        soldValue: 0,
        receivedValue: 0,
        adjustPositive: 0,
        adjustNegative: 0,
        opening: 0,
        closing: 0,
      });
    }

    // When the stock ledger already covers the analysed period, its movements
    // are the authoritative flows (exact BOM/UOM at transaction time, voided
    // sales already netted). Older periods fall back to document-derived
    // flows, which is the best available evidence before the ledger existed.
    const ledgerStart = ledgerActivatedAt?.slice(0, 10) ?? null;
    // An empty ledger period is still authoritative: zero movements is valid
    // and must not silently switch to approximate document reconstruction.
    const useLedger = !!ledgerStart && from >= ledgerStart;

    type Flow = { sold: number; received: number; adj: number; soldValue: number; receivedValue: number };
    const periodFlow = new Map<string, Flow>();
    const afterFlow = new Map<string, Flow>();
    if (useLedger) {
      for (const m of movements) {
        if (!m.itemId) continue;
        const d = localISODate(m.occurredAt);
        const bucket = d >= from && d <= to ? periodFlow : d > to ? afterFlow : null;
        if (!bucket) continue;
        const acc = bucket.get(m.itemId) ?? { sold: 0, received: 0, adj: 0, soldValue: 0, receivedValue: 0 };
        const movementValue = Math.abs(m.qtyBase) * (m.unitCost ?? map.get(m.itemId)?.item.cost ?? 0);
        switch (m.sourceType) {
          case "sale":
            acc.sold += -m.qtyBase;
            acc.soldValue += movementValue;
            break;
          case "sale_void":
            acc.sold += -m.qtyBase;
            acc.soldValue -= movementValue;
            break;
          case "po_receipt":
            acc.received += m.qtyBase;
            acc.receivedValue += movementValue;
            break;
          case "po_return":
            // Supplier returns are stock outflows, not purchases. Keep the
            // signed quantity in the receipt bucket for the balance equation,
            // while the report's net movement remains negative.
            acc.received += m.qtyBase;
            acc.receivedValue -= movementValue;
            break;
          case "opening":
            // Opening/baseline quantities are real inflows at ledger start;
            // ignoring them makes periods containing activation reconcile low.
            acc.received += m.qtyBase;
            acc.receivedValue += movementValue;
            break;
          case "adjustment":
          case "stocktake":
            acc.adj += m.qtyBase;
            break;
          default:
            break;
        }
        bucket.set(m.itemId, acc);
      }
    } else {
      // Sales sold-in-period, in BASE units. Uses the same delta engine the
      // stock ledger posts with, so "sold" equals what checkout moved.
      for (const s of sales) {
        if (s.voidedAt) continue;
        const d = localISODate(s.createdAt);
        if (d < from || d > to) continue;
        for (const { id, delta } of stockDeltasForLines(s.lines, items, conversions, uoms)) {
          const row = map.get(id);
          if (row) row.sold += Math.abs(delta);
        }
      }

      // Received-in-period. Partial deliveries count too (they posted stock
      // even while the PO stays 'ordered'); the stored figure is cumulative
      // base units.
      for (const p of pos) {
        if (p.status === "cancelled") continue;
        const ra = p.receivedAt || p.updatedAt;
        if (!ra) continue;
        const d = ra.slice(0, 10);
        if (d < from || d > to) continue;
        for (const line of p.lines) {
          const row = map.get(line.materialId);
          if (!row) continue;
          row.received += Number(line.receivedBaseQty ?? line.receivedQty ?? 0);
        }
      }

      // Adjustments in-period
      for (const a of adjustments) {
        const row = map.get(a.itemId);
        if (!row) continue;
        if (a.qtyChange >= 0) row.adjustPositive += a.qtyChange;
        else row.adjustNegative += Math.abs(a.qtyChange);
      }
    }

    // Reverse-compute Opening / Closing from items.stock snapshot.
    // Movements AFTER `to` roll BACK from now \u2192 closing.
    // Movements DURING [from, to] roll back from closing \u2192 opening.
    for (const row of map.values()) {
      const it = row.item;
      const nowStock = Number(it.stock || 0);

      let sold: number;
      let received: number;
      let netAdj: number;
      let soldAfter = 0;
      let recvAfter = 0;
      let adjAfter = 0;

      if (useLedger) {
        const p = periodFlow.get(it.id) ?? { sold: 0, received: 0, adj: 0, soldValue: 0, receivedValue: 0 };
        const a = afterFlow.get(it.id) ?? { sold: 0, received: 0, adj: 0, soldValue: 0, receivedValue: 0 };
        sold = p.sold;
        received = p.received;
        netAdj = p.adj;
        soldAfter = a.sold;
        recvAfter = a.received;
        adjAfter = a.adj;
        // Table displays the ledger's own figures.
        row.sold = sold;
        row.received = received;
        row.soldValue = p.soldValue;
        row.receivedValue = p.receivedValue;
        row.adjustPositive = Math.max(0, netAdj);
        row.adjustNegative = Math.max(0, -netAdj);
      } else {
        for (const s of sales) {
          if (s.voidedAt) continue;
          const d = localISODate(s.createdAt);
          if (d <= to) continue;
          for (const { id, delta } of stockDeltasForLines(s.lines, items, conversions, uoms)) {
            if (id === it.id) soldAfter += Math.abs(delta);
          }
        }
        for (const p of pos) {
          if (p.status === "cancelled") continue;
          const ra = p.receivedAt || p.updatedAt;
          if (!ra || ra.slice(0, 10) <= to) continue;
          for (const line of p.lines) {
            if (line.materialId !== it.id) continue;
            recvAfter += Number(line.receivedBaseQty ?? line.receivedQty ?? 0);
          }
        }
        for (const a of allAdjustments) {
          if (a.itemId !== it.id) continue;
          if (a.adjustmentDate <= to) continue;
          adjAfter += a.qtyChange;
        }
        sold = row.sold;
        received = row.received;
        netAdj = row.adjustPositive - row.adjustNegative;
        row.soldValue = row.sold * it.cost;
        row.receivedValue = row.received * it.cost;
      }

      // Opening/closing are reverse-computed and may legitimately be negative
      // (an oversold item); clamping would invent stock that does not exist.
      const { opening, closing } = reconcileItem({
        nowStock,
        sold,
        received,
        adjustments: netAdj,
        soldAfter,
        receivedAfter: recvAfter,
        adjustmentsAfter: adjAfter,
      });
      row.closing = closing;
      row.opening = opening;
    }

    return Array.from(map.values()).sort((a, b) =>
      a.item.name.localeCompare(b.item.name)
    );
  }, [stocked, sales, pos, adjustments, allAdjustments, items, conversions, uoms, movements, ledgerActivatedAt, from, to]);

  const filteredRows = useMemo(() => {
    return perItem.filter((r) => {
      if (!itemMatchesQuery(r.item, itemQuery)) return false;
      if (categoryFilter !== "All" && r.item.category !== categoryFilter) return false;
      if (typeFilter !== "All" && r.item.itemType !== typeFilter) return false;
      if (
        supplierFilter !== "All" &&
        !(r.item.suppliers || []).some((s) => s.name === supplierFilter) &&
        r.item.preferredSupplierName !== supplierFilter
      ) {
        return false;
      }
      return true;
    });
  }, [perItem, itemQuery, categoryFilter, typeFilter, supplierFilter]);

  const totals = useMemo(() => {
    const openingValue = filteredRows.reduce(
      (s, r) => s + r.opening * r.item.cost,
      0
    );
    const purchases = filteredRows.reduce(
      (s, r) => s + r.receivedValue,
      0
    );
    const sold = filteredRows.reduce((s, r) => s + r.soldValue, 0);
    const adjustments = filteredRows.reduce(
      (s, r) => s + (r.adjustPositive - r.adjustNegative) * r.item.cost,
      0
    );
    const closingValue = filteredRows.reduce(
      (s, r) => s + r.closing * r.item.cost,
      0
    );
    const variance = closingValue - openingValue - purchases + sold - adjustments;
    return { openingValue, purchases, sold, adjustments, closingValue, variance };
  }, [filteredRows]);

  const currency = settings?.currency || "USD";
  const periodLabel =
    rangeMode === "custom"
      ? `${formatDate(customFrom)} \u2192 ${formatDate(customTo)}`
      : formatMonthByPreference(new Date(year, month, 1));

  const exportCsv = (kind: "summary" | "adjustments") => {
    if (kind === "summary") {
      const rows: string[][] = [
        [
          "SKU",
          "Name",
          "Category",
          "Type",
          "Opening Qty",
          "Purchases",
          "Sold",
          "Adjustments (net)",
          "Closing Qty",
          // Cost-derived columns are withheld unless the user is cleared.
          ...(canViewCosts
            ? ["Unit Cost", "Opening Value", "Purchases Value", "Sold Value", "Closing Value"]
            : []),
        ],
        ...filteredRows.map((r) => {
          const net = r.adjustPositive - r.adjustNegative;
          return [
            r.item.sku,
            r.item.name,
            r.item.category,
            r.item.itemType,
            r.opening.toString(),
            r.received.toString(),
            r.sold.toString(),
            net.toString(),
            r.closing.toString(),
            ...(canViewCosts
              ? [
                  r.item.cost.toFixed(2),
                  (r.opening * r.item.cost).toFixed(2),
                  r.receivedValue.toFixed(2),
                  r.soldValue.toFixed(2),
                  (r.closing * r.item.cost).toFixed(2),
                ]
              : []),
          ];
        }),
      ];
      download(
        `stock-taking-${from}-to-${to}.csv`,
        rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n")
      );
      toast.success("Stock take summary exported");
    } else {
      const rows: string[][] = [
        [
          "Date",
          "Item",
          "Type",
          "Old Stock",
          "Change",
          "New Stock",
          "Reason",
          "Recorded by",
        ],
        ...adjustments.map((a) => [
          a.adjustmentDate,
          a.itemName,
          a.adjustmentType,
          a.oldStock.toString(),
          (a.qtyChange >= 0 ? "+" : "") + a.qtyChange.toString(),
          a.newStock.toString(),
          a.reason || "",
          a.createdByName || "",
        ]),
      ];
      download(
        `stock-adjustments-${from}-to-${to}.csv`,
        rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n")
      );
      toast.success("Adjustments log exported");
    }
  };

  // Blank count sheet for the inventory officer: every stocked item with
  // its system quantity, Counted Qty left empty to fill in (on paper or
  // in Excel). The filled file comes back through "Upload counts".
  const downloadWorksheet = () => {
    const sheet: WorksheetItem[] = stocked.map((i) => ({
      id: i.id,
      sku: i.sku,
      name: i.name,
      category: i.category,
      baseUnit: i.baseUnit,
      stock: Number(i.stock || 0),
    }));
    download(
      `stock-count-worksheet-${todayISO()}.csv`,
      worksheetToCsv(buildWorksheetRows(sheet))
    );
    toast.success(`Count sheet ready · ${sheet.length} items — fill Counted Qty and upload it back`);
  };

  return (
    <div className="p-2.5 md:p-6 space-y-2 md:space-y-4">
      {/* Sticky mobile header (Stock Ledger culture): period control +
          stats + filters stay pinned while the table scrolls beneath.
          Desktop keeps the normal flow. */}
      <div className="space-y-2 md:space-y-4 max-md:sticky max-md:top-0 max-md:z-20 max-md:-mx-2.5 max-md:-mt-2.5 max-md:px-2.5 max-md:pt-2.5 max-md:pb-2.5 max-md:bg-paper max-md:border-b max-md:border-line">
      {/* Mobile filter drawer toggle — collapsed by default for table room. */}
      <button
        onClick={() => setFiltersOpen((o) => !o)}
        aria-expanded={filtersOpen}
        className="md:hidden btn btn-outline btn-sm w-full"
      >
        <SlidersHorizontal className="w-3.5 h-3.5" />
        Period & filters
        <ChevronDown
          className={cn("w-3.5 h-3.5 transition", filtersOpen && "rotate-180")}
        />
      </button>
      {/* Item search: always visible (unlike the period/filter cards), so a
          specific stocked item can be found without opening the drawer. */}
      <div className="relative">
        <Search className="w-3.5 h-3.5 md:w-4 md:h-4 absolute left-2 md:left-3 top-1/2 -translate-y-1/2 text-ink-mute pointer-events-none" />
        <input
          value={itemQuery}
          onChange={(e) => setItemQuery(e.target.value)}
          placeholder="Search stocked item by name, SKU or barcode"
          aria-label="Search stocked items"
          className="input input-sm pl-7 pr-3 md:pl-9 w-full"
        />
      </div>
      {/* Period control */}
      <div className={cn("paper-card p-2.5 md:p-4 flex flex-col md:flex-row md:items-center gap-1.5 md:gap-3", !filtersOpen && "max-md:hidden")}>
        <div className="flex items-center gap-1.5 text-ink-mute min-w-0">
          <ClipboardList className="w-3.5 h-3.5 md:w-4 md:h-4 shrink-0" />
          <div className="min-w-0">
            <div className="text-[7px] md:text-[10px] uppercase tracking-wide md:tracking-widest truncate">Stock analysis period</div>
            <div className="font-display font-bold text-ink text-xs md:text-sm truncate">{periodLabel}</div>
          </div>
        </div>
        {/* Mobile-only control row (Stock Ledger): period toggle and the
            actions dropdown share the first line; the date filter wraps
            as one block directly beneath so nothing hides off-screen. */}
        <div className="md:hidden flex flex-wrap items-center gap-x-1.5 gap-y-1.5">
          <div className="flex items-center gap-1 border rounded-md p-0.5 shrink-0">
            <button
              onClick={() => setRangeMode("month")}
              className={cn(
                "h-6 px-2 rounded text-[9px] font-semibold whitespace-nowrap",
                rangeMode === "month" ? "bg-ink text-paper" : "text-ink-mute"
              )}
            >
              Monthly
            </button>
            <button
              onClick={() => setRangeMode("custom")}
              className={cn(
                "h-6 px-2 rounded text-[9px] font-semibold whitespace-nowrap",
                rangeMode === "custom" ? "bg-ink text-paper" : "text-ink-mute"
              )}
            >
              Custom
            </button>
          </div>
          {rangeMode === "month" ? (
            <div className="flex items-center gap-1 overflow-x-auto scrollbar-none flex-1 min-w-[200px]">
              <button
                onClick={() => {
                  const d = new Date(year, month - 1, 1);
                  setYear(d.getFullYear());
                  setMonth(d.getMonth());
                }}
                className="btn btn-outline btn-sm w-7 p-0 shrink-0"
                aria-label="Previous month"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <GlassSelect
                value={String(month)}
                onChange={(v) => setMonth(Number(v))}
                ariaLabel="Month"
                options={MONTH_NAMES.map((m, i) => ({ value: String(i), label: m }))}
                className="input input-sm select-glass max-md:px-1.5 shrink-0"
              />
              <GlassSelect
                value={String(year)}
                onChange={(v) => setYear(Number(v))}
                ariaLabel="Year"
                options={years.map((y) => ({ value: String(y), label: String(y) }))}
                className="input input-sm select-glass max-md:px-1.5 shrink-0"
              />
              <button
                onClick={() => {
                  const d = new Date(year, month + 1, 1);
                  setYear(d.getFullYear());
                  setMonth(d.getMonth());
                }}
                className="btn btn-outline btn-sm w-7 p-0 shrink-0"
                aria-label="Next month"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-1 overflow-x-auto scrollbar-none flex-1 min-w-[200px]">
              <span className="text-ink-mute text-[9px] shrink-0">From</span>
              <GlassDatePicker
                value={customFrom}
                onChange={setCustomFrom}
                ariaLabel="From date"
                className="input input-sm select-glass max-md:px-1.5 shrink-0"
              />
              <span className="text-ink-mute text-[9px] shrink-0">To</span>
              <GlassDatePicker
                value={customTo}
                onChange={setCustomTo}
                ariaLabel="To date"
                className="input input-sm select-glass max-md:px-1.5 shrink-0"
              />
            </div>
          )}
          <GlassSelect
            value=""
            onChange={(v) => {
              if (!v) return;
              if (v === "summary") exportCsv("summary");
              else if (v === "adjustments") exportCsv("adjustments");
              else if (v === "worksheet") downloadWorksheet();
              else if (v === "print") setPrintSheet(true);
              else if (v === "upload") setUploadOpen(true);
            }}
            ariaLabel="Report actions"
            options={[
              { value: "", label: "Actions…" },
              ...(canCount
                ? [
                    { value: "summary", label: "Summary CSV" },
                    { value: "worksheet", label: "Count sheet" },
                    { value: "print", label: "Print sheet" },
                  ]
                : []),
              ...(canAdjust
                ? [
                    { value: "adjustments", label: "Adjustments CSV" },
                    { value: "upload", label: "Upload counts" },
                  ]
                : []),
            ]}
            className="input input-sm select-glass max-md:px-1.5 shrink-0"
          />
        </div>
        <div className="max-md:hidden flex items-center gap-1 border rounded-md p-0.5 shrink-0">
          <button
            onClick={() => setRangeMode("month")}
            className={cn(
              "h-6 md:h-8 px-2 md:px-3 rounded text-[9px] md:text-xs font-semibold",
              rangeMode === "month" ? "bg-ink text-paper" : "text-ink-mute"
            )}
          >
            Monthly
          </button>
          <button
            onClick={() => setRangeMode("custom")}
            className={cn(
              "h-6 md:h-8 px-2 md:px-3 rounded text-[9px] md:text-xs font-semibold",
              rangeMode === "custom" ? "bg-ink text-paper" : "text-ink-mute"
            )}
          >
            Custom
          </button>
        </div>
        {rangeMode === "month" ? (
          <div className="max-md:hidden flex items-center gap-1 md:gap-2 md:flex-1">
            <button
              onClick={() => {
                const d = new Date(year, month - 1, 1);
                setYear(d.getFullYear());
                setMonth(d.getMonth());
              }}
              className="btn btn-outline btn-sm w-7 md:w-9 p-0 shrink-0"
            >
              <ChevronLeft className="w-3.5 h-3.5 md:w-4 md:h-4" />
            </button>
            <GlassSelect
              value={String(month)}
              onChange={(v) => setMonth(Number(v))}
              ariaLabel="Month"
              options={MONTH_NAMES.map((m, i) => ({ value: String(i), label: m }))}
              className="input input-sm select-glass max-md:px-1.5"
            />
            <GlassSelect
              value={String(year)}
              onChange={(v) => setYear(Number(v))}
              ariaLabel="Year"
              options={years.map((y) => ({ value: String(y), label: String(y) }))}
              className="input input-sm select-glass max-md:px-1.5"
            />
            <button
              onClick={() => {
                const d = new Date(year, month + 1, 1);
                setYear(d.getFullYear());
                setMonth(d.getMonth());
              }}
              className="btn btn-outline btn-sm w-7 md:w-9 p-0 shrink-0"
            >
              <ChevronRight className="w-3.5 h-3.5 md:w-4 md:h-4" />
            </button>
          </div>
        ) : (
          <div className="max-md:hidden flex items-center gap-1 md:gap-2 md:flex-1">
            <span className="text-ink-mute text-[9px] md:text-xs shrink-0">From</span>
            <GlassDatePicker
              value={customFrom}
              onChange={setCustomFrom}
              ariaLabel="From date"
              className="input input-sm select-glass max-md:px-1.5"
            />
            <span className="text-ink-mute text-[9px] md:text-xs shrink-0">To</span>
            <GlassDatePicker
              value={customTo}
              onChange={setCustomTo}
              ariaLabel="To date"
              className="input input-sm select-glass max-md:px-1.5"
            />
          </div>
        )}
        <div className="hidden md:flex gap-1 md:gap-2 flex-wrap">
          <button onClick={() => exportCsv("summary")} className="btn btn-outline btn-sm">
            <Download className="w-3.5 h-3.5 md:w-4 md:h-4" /> Summary CSV
          </button>
          <button onClick={() => exportCsv("adjustments")} className="btn btn-outline btn-sm">
            <Download className="w-3.5 h-3.5 md:w-4 md:h-4" /> Adjustments CSV
          </button>
          <button onClick={downloadWorksheet} className="btn btn-outline btn-sm" title="Blank count sheet: System Qty filled, Counted Qty empty">
            <ClipboardList className="w-3.5 h-3.5 md:w-4 md:h-4" /> Count sheet
          </button>
          <button onClick={() => setPrintSheet(true)} className="btn btn-outline btn-sm" title="Print a paper count sheet">
            <Printer className="w-3.5 h-3.5 md:w-4 md:h-4" /> Print sheet
          </button>
          {canAdjust && (
            <button onClick={() => setUploadOpen(true)} className="btn btn-primary btn-sm" title="Upload a filled count sheet">
              <Upload className="w-3.5 h-3.5 md:w-4 md:h-4" /> Upload counts
            </button>
          )}
        </div>
      </div>

      {/* Summary tiles - value tiles are cost data, withheld unless cleared */}
      {canViewCosts && (
      <div className="grid grid-cols-3 md:grid-cols-6 gap-1.5 md:gap-2">
        <StatCard
          label="Opening"
          value={formatMoney(totals.openingValue, currency)}
          fullValue={formatCurrency(totals.openingValue, currency)}
        />
        <StatCard
          label="Purchases"
          value={formatMoney(totals.purchases, currency)}
          fullValue={formatCurrency(totals.purchases, currency)}
          tone="success"
        />
        <StatCard
          label="Sold"
          value={formatMoney(totals.sold, currency)}
          fullValue={formatCurrency(totals.sold, currency)}
          tone="danger"
        />
        <StatCard
          label="Adjustments"
          value={formatMoney(totals.adjustments, currency)}
          fullValue={formatCurrency(totals.adjustments, currency)}
          tone={totals.adjustments >= 0 ? "success" : "danger"}
        />
        <StatCard
          label="Closing"
          value={formatMoney(totals.closingValue, currency)}
          fullValue={formatCurrency(totals.closingValue, currency)}
        />
        <StatCard
          label="Variance"
          value={formatMoney(totals.variance, currency)}
          fullValue={formatCurrency(totals.variance, currency)}
          tone={Math.abs(totals.variance) < 0.01 ? "success" : "danger"}
        />
      </div>
      )}

      {/* Filters */}
      <div className={cn("paper-card p-2.5 md:p-3 grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] md:grid-cols-4 items-center md:items-end gap-x-1.5 gap-y-1.5 md:gap-3", !filtersOpen && "max-md:hidden")}>
        <div className="max-md:contents">
          <label htmlFor="st-category" className="label max-md:text-[9px] max-md:whitespace-nowrap">Category</label>
          <GlassSelect
            id="st-category"
            value={categoryFilter}
            onChange={setCategoryFilter}
            ariaLabel="Category"
            options={[
              { value: "All", label: "All categories" },
              ...categories.map((c) => ({ value: c, label: c })),
            ]}
            className="input input-sm select-glass min-w-0 max-md:px-1.5 md:mt-1"
          />
        </div>
        <div className="max-md:contents">
          <label htmlFor="st-item-type" className="label max-md:text-[9px] max-md:whitespace-nowrap">Type</label>
          <GlassSelect
            id="st-item-type"
            value={typeFilter}
            onChange={setTypeFilter}
            ariaLabel="Item type"
            options={[
              { value: "All", label: "All types" },
              { value: "material", label: "Material" },
              { value: "intermediate", label: "Intermediate" },
              { value: "ready", label: "Ready" },
            ]}
            className="input input-sm select-glass min-w-0 max-md:px-1.5 md:mt-1"
          />
        </div>
        <div className="max-md:contents">
          <label htmlFor="st-supplier" className="label max-md:text-[9px] max-md:whitespace-nowrap">Supplier</label>
          <GlassSelect
            id="st-supplier"
            value={supplierFilter}
            onChange={setSupplierFilter}
            ariaLabel="Supplier"
            options={[
              { value: "All", label: "All suppliers" },
              ...supplierOptions.map((s) => ({ value: s, label: s })),
            ]}
            className="input input-sm select-glass min-w-0 max-md:px-1.5 md:mt-1"
          />
        </div>
        <div className="col-span-2 md:col-span-1 text-[9px] md:text-[11px] text-ink-mute md:self-end md:pb-1">
          {filteredRows.length} of {stocked.length} stocked items · {adjustments.length} adjustments in range
        </div>
      </div>
      </div>

      {/* Table */}
      <div className="paper-card overflow-hidden">
        <div className="overflow-auto max-h-[60vh]">
          <table className="w-full text-[10px] md:text-sm">
            <thead>
              <tr className="text-left text-[8px] md:text-[10px] uppercase tracking-wide md:tracking-widest text-ink-mute bg-paper sticky top-0">
                <th className="p-1.5 pl-2 md:p-2 md:pl-3">Item</th>
                <th className="p-1.5 hidden md:table-cell">Type</th>
                <th className="p-1.5 text-right hidden md:table-cell">Opening</th>
                <th className="p-1.5 text-right hidden md:table-cell">Purchases</th>
                <th className="p-1.5 text-right hidden md:table-cell">Sold</th>
                <th className="p-1.5 text-right hidden md:table-cell">Adjust</th>
                <th className="p-1.5 text-right">Closing</th>
                {canViewCosts && (
                  <>
                    <th className="p-1.5 text-right hidden lg:table-cell">Unit cost</th>
                    <th className="p-1.5 text-right">Value</th>
                  </>
                )}
                {canAdjust && <th className="p-1.5 pr-2 md:pr-3"></th>}
              </tr>
            </thead>
            <tbody>
              {itemsLoading ? (
                <tr>
                  <td colSpan={10} className="p-6 md:p-10 text-center text-ink-mute">
                    Loading...
                  </td>
                </tr>
              ) : filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={10} className="p-6 md:p-10 text-center text-ink-mute">
                    No stocked items match the filters.
                  </td>
                </tr>
              ) : (
                filteredRows.map((r) => {
                  const net = r.adjustPositive - r.adjustNegative;
                  return (
                    <tr key={r.item.id} className="border-t hover:bg-paper/40">
                      <td className="p-1 pl-2 md:p-2 md:pl-3 h-[30px] md:h-[34px]">
                        <div className="font-semibold text-[10px] md:text-xs leading-tight truncate max-w-[130px] md:max-w-none">{r.item.name}</div>
                        <div className="text-[8px] md:text-[10px] text-ink-mute num leading-tight">{r.item.sku}</div>
                      </td>
                      <td className="p-1 md:p-2 hidden md:table-cell">
                        <span className="chip text-[10px] px-2 py-0 bg-ink/5 border">
                          {r.item.itemType}
                        </span>
                      </td>
                      <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs whitespace-nowrap hidden md:table-cell">{formatQuantity(r.opening)}</td>
                      <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs text-success whitespace-nowrap hidden md:table-cell">
                        {r.received > 0 ? `+${formatQuantity(r.received)}` : "\u2014"}
                      </td>
                      <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs text-danger whitespace-nowrap hidden md:table-cell">
                        {r.sold > 0 ? `-${formatQuantity(r.sold)}` : "\u2014"}
                      </td>
                      <td
                        className={cn(
                          "p-1 md:p-2 text-right num text-[10px] md:text-xs whitespace-nowrap hidden md:table-cell",
                          net > 0 && "text-success",
                          net < 0 && "text-danger"
                        )}
                      >
                        {net === 0 ? "\u2014" : (net > 0 ? "+" : "") + formatQuantity(net)}
                      </td>
                      <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs font-semibold whitespace-nowrap">
                        {formatQuantity(r.closing)}
                      </td>
                      {canViewCosts && (
                        <>
                          <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs whitespace-nowrap hidden lg:table-cell">
                            {formatCurrency(r.item.cost, currency)}
                          </td>
                          <td className="p-1 md:p-2 text-right num text-[10px] md:text-xs font-bold whitespace-nowrap">
                            {formatMoney(r.closing * r.item.cost, currency)}
                          </td>
                        </>
                      )}
                      {canAdjust && (
                        <td className="p-1 pr-2 md:p-2 md:pr-3 text-right">
                          <button
                            onClick={() => setAdjustItem(r.item)}
                            className="inline-flex items-center justify-center h-6 w-6 md:h-7 md:w-auto md:px-2 p-0 rounded text-[10px] md:text-[11px] text-ink-mute hover:bg-paper"
                            title="Adjust stock"
                          >
                            <Edit3 className="w-3 h-3" />
                            <span className="hidden md:inline md:ml-1">Adjust</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Adjustments log */}
      <div className="paper-card overflow-hidden">
        <div className="p-2.5 md:p-3 border-b flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[7px] md:text-[11px] uppercase tracking-wide md:tracking-widest text-ink-mute">
              Stock adjustments log
            </div>
            <h3 className="font-display text-sm md:text-base font-bold">Manual movements in period</h3>
          </div>
          <div className="text-[9px] md:text-xs text-ink-mute shrink-0">{adjustments.length} entries</div>
        </div>
        <div className="overflow-auto max-h-64 scroll-lined">
          <table className="w-full text-[10px] md:text-sm">
            <thead>
              <tr className="text-left text-[8px] md:text-[10px] uppercase tracking-wide md:tracking-widest text-ink-mute bg-paper/40 sticky top-0">
                <th className="p-1.5 pl-2 md:p-2 md:pl-4">Date</th>
                <th className="p-1.5 md:p-2">Item</th>
                <th className="p-1.5 md:p-2 hidden md:table-cell">Type</th>
                <th className="p-1.5 text-right hidden md:table-cell">Old</th>
                <th className="p-1.5 text-right">Change</th>
                <th className="p-1.5 text-right">New</th>
                <th className="p-1.5 hidden lg:table-cell">Reason</th>
                <th className="p-1.5 pr-2 md:pr-4 hidden lg:table-cell">By</th>
              </tr>
            </thead>
            <tbody>
              {adjustments.length === 0 ? (
                <tr>
                  <td colSpan={8} className="p-5 md:p-6 text-center text-ink-mute text-[10px] md:text-xs">
                    No stock adjustments in this period.
                  </td>
                </tr>
              ) : (
                adjustments.map((a: StockAdjustment) => (
                  <tr key={a.id} className="border-t hover:bg-paper/40">
                    <td className="px-1.5 pl-2 md:px-2 md:pl-3 h-[21px] md:h-[28px] text-[9px] md:text-xs whitespace-nowrap">{formatDate(a.adjustmentDate)}</td>
                    <td className="px-1.5 md:px-2 h-[21px] md:h-[28px] font-semibold text-[10px] md:text-xs truncate max-w-[110px] md:max-w-none">{a.itemName}</td>
                    <td className="px-1.5 md:px-2 h-[21px] md:h-[28px] text-ink-mute hidden md:table-cell">{a.adjustmentType}</td>
                    <td className="px-1.5 md:px-2 h-[21px] md:h-[28px] text-right num hidden md:table-cell">{a.oldStock}</td>
                    <td
                      className={cn(
                        "px-1.5 md:px-2 h-[21px] md:h-[28px] text-right num font-semibold",
                        a.qtyChange > 0 && "text-success",
                        a.qtyChange < 0 && "text-danger"
                      )}
                    >
                      {a.qtyChange > 0 ? "+" : ""}
                      {a.qtyChange}
                    </td>
                    <td className="px-1.5 md:px-2 h-[21px] md:h-[28px] text-right num">{a.newStock}</td>
                    <td className="px-1.5 md:px-2 h-[21px] md:h-[28px] text-ink-mute truncate max-w-[160px] hidden lg:table-cell">{a.reason || "\u2014"}</td>
                    <td className="px-1.5 pr-2 md:pr-4 h-[21px] md:h-[28px] text-ink-mute hidden lg:table-cell">{a.createdByName || "\u2014"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Ledger proof: every quantity that moved stock, newest first. */}
      <div className="paper-card overflow-hidden">
        <button
          type="button"
          onClick={() => setMovementsOpen((o) => !o)}
          aria-expanded={movementsOpen}
          className="w-full flex items-center justify-between gap-2 p-2.5 md:p-3 text-left"
        >
          <span className="inline-flex items-center gap-1.5 text-[9px] md:text-[11px] uppercase tracking-wide md:tracking-widest text-ink-mute">
            <History className="w-3.5 h-3.5 md:w-4 md:h-4" />
            Stock ledger · latest {recentMovements.length}
          </span>
          <ChevronDown
            className={cn("w-3.5 h-3.5 md:w-4 md:h-4 text-ink-mute transition", movementsOpen && "rotate-180")}
          />
        </button>
        {movementsOpen && (
          <div className="border-t">
            {recentMovements.length === 0 ? (
              <div className="p-4 text-[11px] md:text-sm text-ink-mute text-center">
                No movements recorded yet. Run the stock_movements migration to start the ledger.
              </div>
            ) : (
              <>
                {/* Desktop ledger table */}
                <div className="hidden md:block overflow-auto max-h-[40vh] scroll-lined">
                  <table className="w-full text-[11px]">
                    <thead>
                      <tr className="text-left text-[9px] uppercase tracking-widest text-ink-mute bg-paper sticky top-0">
                        <th className="p-2 pl-3">When</th>
                        <th className="p-2">Source</th>
                        <th className="p-2">Item</th>
                        <th className="p-2 text-right">Qty</th>
                        <th className="p-2">Reason</th>
                        <th className="p-2 pr-3">By</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentMovements.map((m) => (
                        <tr key={m.id} className="border-t">
                          <td className="p-2 pl-3 text-ink-mute whitespace-nowrap num">
                            {formatDate(m.occurredAt)}
                          </td>
                          <td className="p-2 whitespace-nowrap">
                            <span className={cn("chip border text-[9px] px-1.5", MOVEMENT_TONE[m.sourceType])}>
                              {MOVEMENT_LABEL[m.sourceType]}
                            </span>
                          </td>
                          <td className="p-2 truncate max-w-[200px]">
                            {m.itemId ? itemNameById.get(m.itemId) ?? m.itemId.slice(0, 8) : "Deleted item"}
                          </td>
                          <td className={cn("p-2 text-right num font-bold", m.qtyBase >= 0 ? "text-success" : "text-danger")}>
                            {m.qtyBase > 0 ? "+" : ""}
                            {formatQuantity(m.qtyBase)}
                          </td>
                          <td className="p-2 truncate max-w-[240px] text-ink-mute">{m.reason || "—"}</td>
                          <td className="p-2 pr-3 text-ink-mute truncate max-w-[120px]">
                            {m.actorName || "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {/* Mobile ledger rows */}
                <div className="md:hidden divide-y">
                  {recentMovements.map((m) => (
                    <div key={m.id} className="flex items-start gap-1.5 px-2 py-1 text-[10px] leading-tight">
                      <span className={cn("chip border text-[8px] px-1 shrink-0 mt-px", MOVEMENT_TONE[m.sourceType])}>
                        {MOVEMENT_LABEL[m.sourceType]}
                      </span>
                      <span className="flex-1 min-w-0">
                        <span className="font-semibold truncate block">
                          {m.itemId ? itemNameById.get(m.itemId) ?? m.itemId.slice(0, 8) : "Deleted item"}
                        </span>
                        <span className="text-ink-mute block truncate">
                          {formatDate(m.occurredAt)}
                          {m.reason ? ` · ${m.reason}` : m.actorName ? ` · ${m.actorName}` : ""}
                        </span>
                      </span>
                      <span className={cn("num font-bold shrink-0", m.qtyBase >= 0 ? "text-success" : "text-danger")}>
                        {m.qtyBase > 0 ? "+" : ""}
                        {formatQuantity(m.qtyBase)}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {adjustItem && (
        <StockAdjustModal
          item={adjustItem}
          onClose={() => setAdjustItem(null)}
          actor={actor}
        />
      )}

      {uploadOpen && (
        <WorksheetUploadModal onClose={() => setUploadOpen(false)} actor={actor} />
      )}

      {printSheet && (
        <PrintablePortal>
          <WorksheetPrintSheet
            shopName={settings?.shopName || "Stock count"}
            date={todayISO()}
            rows={stocked.map((i) => ({
              sku: i.sku,
              name: i.name,
              unit: i.baseUnit,
              system: Number(i.stock || 0),
            }))}
            onDone={closePrint}
          />
        </PrintablePortal>
      )}
    </div>
  );
}

/** Paper count sheet: generous blank Counted/Notes cells for handwriting,
 *  plus sign-off lines. Rendered inside PrintablePortal so ONLY this
 *  sheet prints (the app shell is hidden by the print CSS). */
function WorksheetPrintSheet({
  shopName,
  date,
  rows,
  onDone,
}: {
  shopName: string;
  date: string;
  rows: { sku: string; name: string; unit: string; system: number }[];
  onDone: () => void;
}) {
  useEffect(() => {
    const t = setTimeout(() => window.print(), 150);
    window.addEventListener("afterprint", onDone);
    // Fallback for environments where afterprint never fires.
    const t2 = setTimeout(onDone, 5000);
    return () => {
      clearTimeout(t);
      clearTimeout(t2);
      window.removeEventListener("afterprint", onDone);
    };
  }, [onDone]);

  return (
    <div style={{ fontFamily: "Arial, Helvetica, sans-serif", color: "#000" }}>
      <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0 }}>{shopName} — Physical stock count</h1>
      <p style={{ fontSize: 12, margin: "4px 0 12px" }}>
        Date: {formatDate(date)} · {rows.length} items · Count each item, write the counted quantity, return the sheet for upload.
      </p>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
        <thead>
          <tr>
            {["#", "SKU", "Item", "Unit", "System", "Counted", "Notes"].map((h) => (
              <th
                key={h}
                style={{ border: "1px solid #000", padding: "6px 8px", textAlign: h === "Item" || h === "Notes" ? "left" : "center", background: "#eee" }}
              >
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ix) => (
            <tr key={r.sku || ix}>
              <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "center" }}>{ix + 1}</td>
              <td style={{ border: "1px solid #000", padding: "6px 8px" }}>{r.sku}</td>
              <td style={{ border: "1px solid #000", padding: "6px 8px" }}>{r.name}</td>
              <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "center" }}>{r.unit}</td>
              <td style={{ border: "1px solid #000", padding: "6px 8px", textAlign: "right" }}>{r.system}</td>
              <td style={{ border: "1px solid #000", padding: "6px 8px", height: 28 }} />
              <td style={{ border: "1px solid #000", padding: "6px 8px" }} />
            </tr>
          ))}
        </tbody>
      </table>
      <div style={{ display: "flex", gap: 32, marginTop: 24, fontSize: 12 }}>
        <div>Counted by: ______________________</div>
        <div>Checked by: ______________________</div>
        <div>Date: __________</div>
      </div>
    </div>
  );
}

/** Upload a filled count sheet (CSV). Rows are matched by SKU (or exact
 *  item name), validated, previewed, then applied as `stocktake`
 *  adjustments — skipping zero-delta lines. Blank counted cells mean
 *  "not counted" and are never applied. */
function WorksheetUploadModal({
  onClose,
  actor,
}: {
  onClose: () => void;
  actor?: { id: string; name: string; role?: string };
}) {
  const { data: items = [] } = useItems();
  const { data: uoms = [] } = useUoms();
  const create = useCreateStockAdjustment();
  const [fileName, setFileName] = useState("");
  const [text, setText] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState<{
    applied: number;
    queued: number;
    skipped: number;
    failed: { ref: string; reason: string }[];
  } | null>(null);

  const stocked = useMemo(
    () =>
      items.filter(
        (i) => i.itemType === "material" || i.itemType === "intermediate" || i.itemType === "ready"
      ),
    [items]
  );

  const plan = useMemo(() => {
    if (text === null) return null;
    try {
      return planWorksheetUpload(
        parseCsv(text),
        stocked.map(
          (i): WorksheetItem => ({
            id: i.id,
            sku: i.sku,
            name: i.name,
            category: i.category,
            baseUnit: i.baseUnit,
            stock: Number(i.stock || 0),
          })
        )
      );
    } catch {
      return null;
    }
  }, [text, stocked]);

  const pick = async (f: File | undefined) => {
    if (!f) return;
    setFileName(f.name);
    setResult(null);
    setReadError(null);
    try {
      setText(await f.text());
    } catch {
      setReadError("Could not read that file — try exporting a fresh count sheet first.");
    }
  };

  const apply = async () => {
    if (!plan || applying) return;
    setApplying(true);
    setResult(null);
    const fresh = new Map(items.map((i) => [i.id, i]));
    let applied = 0;
    let queued = 0;
    let skipped = 0;
    const failed: { ref: string; reason: string }[] = [];
    setProgress({ done: 0, total: plan.planned.length });
    let done = 0;
    for (const p of plan.planned) {
      const live = fresh.get(p.item.id);
      const oldStock = Number(live?.stock ?? p.item.stock ?? 0);
      const delta = p.counted - oldStock;
      if (delta === 0) {
        skipped++;
      } else {
        const check = validateTransactionQty(p.counted, live?.baseUnit || p.item.baseUnit, uoms, {
          itemAllowDecimalQty: live?.allowDecimalQty,
          label: p.item.name,
        });
        if (!check.ok) {
          failed.push({ ref: p.item.sku || p.item.name, reason: check.reason });
        } else {
          try {
            await create.mutateAsync({
              itemId: p.item.id,
              itemName: p.item.name,
              oldStock,
              newStock: p.counted,
              reason: p.note || "Physical count upload",
              adjustmentType: "stocktake",
              adjustmentDate: todayISO(),
              actor,
            });
            applied++;
          } catch (err) {
            const { isOfflineQueuedError } = await import("@/hooks/useOfflineQueue");
            if (isOfflineQueuedError(err)) queued++;
            else failed.push({ ref: p.item.sku || p.item.name, reason: toErrorMessage(err, "Failed") });
          }
        }
      }
      done++;
      setProgress({ done, total: plan.planned.length });
    }
    setApplying(false);
    setResult({ applied, queued, skipped, failed });
    if (applied > 0 || queued > 0) {
      toast.success(
        `Count applied · ${applied} adjusted${queued ? ` · ${queued} queued offline` : ""}${
          skipped ? ` · ${skipped} unchanged` : ""
        }${failed.length ? ` · ${failed.length} failed` : ""}`
      );
    } else if (failed.length === 0) {
      toast.success("Nothing to apply — every counted line already matches system stock");
    }
  };

  const toApply = (plan?.planned || []).filter((p) => p.delta !== 0);
  const noChange = (plan?.planned || []).filter((p) => p.delta === 0);

  return (
    <div className="fixed inset-0 z-50 bg-ink/50 flex items-center justify-center p-2 sm:p-4 animate-fade-in">
      <div className="paper-card w-full max-w-2xl overflow-hidden max-h-[95dvh] flex flex-col">
        <div className="p-3 sm:p-4 border-b flex items-center justify-between shrink-0">
          <div>
            <div className="text-[10px] sm:text-[11px] uppercase tracking-widest text-ink-mute">
              Stock take
            </div>
            <h2 className="font-display text-base sm:text-lg font-bold">Upload counted sheet</h2>
          </div>
          <button aria-label="Close" title="Close" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0 tap-target" disabled={applying}>
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-3 sm:p-4 space-y-2 sm:space-y-3 overflow-auto scroll-lined">
          <div>
            <label htmlFor="st-worksheet-file" className="label">Filled count sheet (.csv)</label>
            <input
              id="st-worksheet-file"
              type="file"
              accept=".csv,text/csv"
              disabled={applying}
              onChange={(e) => pick(e.target.files?.[0])}
              className="input mt-1"
            />
            {fileName && (
              <div className="text-[10px] sm:text-xs text-ink-mute mt-1 truncate">{fileName}</div>
            )}
          </div>

          {readError && <div className="text-xs text-danger">{readError}</div>}
          {plan === null && text !== null && !readError && (
            <div className="text-xs text-danger">That file could not be understood as a count sheet.</div>
          )}

          {plan && (
            <div className="space-y-2 text-[11px] sm:text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                <MiniCount label="To apply" value={toApply.length} tone="success" />
                <MiniCount label="No change" value={noChange.length} />
                <MiniCount label="Not counted" value={plan.skippedBlank} />
                <MiniCount
                  label="Problems"
                  value={plan.unknown.length + plan.invalid.length}
                  tone={plan.unknown.length + plan.invalid.length > 0 ? "danger" : undefined}
                />
              </div>

              {toApply.length > 0 && (
                <div className="border rounded-md overflow-hidden">
                  <div className="bg-paper/60 px-2 py-1 text-[9px] sm:text-[10px] uppercase tracking-widest text-ink-mute">
                    Adjustments to record
                  </div>
                  <div className="max-h-44 overflow-auto scroll-lined divide-y">
                    {toApply.slice(0, 50).map((p) => (
                      <div key={p.item.id} className="px-2 py-1 flex items-center justify-between gap-2">
                        <span className="truncate font-semibold">{p.item.name}</span>
                        <span className="num whitespace-nowrap text-ink-mute">
                          {p.item.stock} → <span className={cn("font-bold", p.delta > 0 ? "text-success" : "text-danger")}>
                            {p.counted} ({p.delta > 0 ? "+" : ""}{p.delta})
                          </span>
                        </span>
                      </div>
                    ))}
                    {toApply.length > 50 && (
                      <div className="px-2 py-1 text-ink-mute">…and {toApply.length - 50} more</div>
                    )}
                  </div>
                </div>
              )}

              {plan.unknown.length > 0 && (
                <div className="text-ink-mute">Unknown — not in catalog, skipped: {plan.unknown.slice(0, 10).join(", ")}{plan.unknown.length > 10 ? ` (+${plan.unknown.length - 10} more)` : ""}</div>
              )}
              {plan.invalid.length > 0 && (
                <div className="text-danger">
                  Invalid quantities: {plan.invalid.slice(0, 5).map((f) => `${f.ref} (${f.reason})`).join("; ")}
                  {plan.invalid.length > 5 ? ` (+${plan.invalid.length - 5} more)` : ""}
                </div>
              )}
              {plan.duplicates.length > 0 && (
                <div className="text-ink-mute">Duplicate lines in file (last copy wins): {plan.duplicates.join(", ")}</div>
              )}

              {applying && (
                <div>
                  <div className="h-2 rounded bg-ink/10 overflow-hidden">
                    <div
                      className="h-full bg-magenta-reg transition-all"
                      style={{ width: `${progress.total ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
                    />
                  </div>
                  <div className="text-ink-mute mt-1">Recording {progress.done} of {progress.total}…</div>
                </div>
              )}

              {result && (
                <div className="border rounded-md p-2 bg-paper/50 space-y-0.5">
                  <div className="font-semibold">Result: {result.applied} adjusted{result.queued ? ` · ${result.queued} queued offline` : ""}{result.skipped ? ` · ${result.skipped} unchanged` : ""}</div>
                  {result.failed.length > 0 && (
                    <div className="text-danger">
                      {result.failed.length} failed: {result.failed.slice(0, 5).map((f) => `${f.ref} (${f.reason})`).join("; ")}
                      {result.failed.length > 5 ? ` (+${result.failed.length - 5} more)` : ""}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="p-3 sm:p-4 border-t flex justify-end gap-1.5 sm:gap-2 shrink-0">
          <button onClick={onClose} className="btn btn-outline" disabled={applying}>Close</button>
          <button
            onClick={apply}
            disabled={applying || !plan || toApply.length === 0}
            className="btn btn-primary"
          >
            <Upload className="w-4 h-4" />
            {applying ? `Recording ${progress.done}/${progress.total}…` : `Record ${toApply.length} adjustment${toApply.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function MiniCount({ label, value, tone }: { label: string; value: number; tone?: "success" | "danger" }) {
  return (
    <div className="border rounded-md p-1.5 text-center">
      <div className={cn("num font-bold text-sm", tone === "success" && "text-success", tone === "danger" && "text-danger")}>
        {value}
      </div>
      <div className="text-[9px] uppercase tracking-widest text-ink-mute">{label}</div>
    </div>
  );
}

function StockAdjustModal({
  item,
  onClose,
  actor,
}: {
  item: Item;
  onClose: () => void;
  actor?: { id: string; name: string; role?: string };
}) {
  const create = useCreateStockAdjustment();
  const { data: uoms = [] } = useUoms();
  const [mode, setMode] = useState<"set" | "add">("set");
  const [value, setValue] = useState<number>(item.stock);
  const [reason, setReason] = useState("");
  const [type, setType] = useState<
    "manual" | "stocktake" | "correction"
  >("stocktake");
  const [date, setDate] = useState(todayISO());

  const newStock =
    mode === "set" ? Math.max(0, value) : Math.max(0, item.stock + value);
  const delta = newStock - item.stock;

  const submit = async () => {
    if (delta === 0) return toast.error("No change in stock");
    // Stock ledger is kept in base units: absolute levels must satisfy
    // the base UOM's divisibility (§7 — never rounded, rejected instead).
    {
      const check = validateTransactionQty(newStock, item.baseUnit, uoms, {
        itemAllowDecimalQty: item.allowDecimalQty,
        label: `${item.name} stock`,
      });
      if (!check.ok) return toast.error(check.reason);
    }
    try {
      await create.mutateAsync({
        itemId: item.id,
        itemName: item.name,
        oldStock: item.stock,
        newStock,
        reason: reason || null,
        adjustmentType: type,
        adjustmentDate: date,
        actor,
      });
      toast.success(`${item.name} adjusted \u00b7 ${delta > 0 ? "+" : ""}${delta}`);
      onClose();
    } catch (err) {
      const { isOfflineQueuedError } = await import("@/hooks/useOfflineQueue");
      if (isOfflineQueuedError(err)) {
        toast.success("Adjustment queued — will sync when you're back online");
        onClose();
        return;
      }
      toast.error(toErrorMessage(err, "Failed"));
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-ink/50 flex items-center justify-center p-2 sm:p-4 animate-fade-in">
      <div className="paper-card w-full max-w-md overflow-hidden max-h-[95dvh] flex flex-col">
        <div className="p-3 sm:p-4 border-b flex items-center justify-between shrink-0">
          <div>
            <div className="text-[10px] sm:text-[11px] uppercase tracking-widest text-ink-mute">
              Adjust stock
            </div>
            <h2 className="font-display text-base sm:text-lg font-bold">{item.name}</h2>
            <div className="text-[10px] sm:text-xs text-ink-mute">
              Current: {item.stock} {item.baseUnit}
            </div>
          </div>
          <button aria-label="Close" title="Close" onClick={onClose} className="btn btn-ghost h-8 w-8 p-0 tap-target">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-3 sm:p-4 space-y-2 sm:space-y-3 overflow-auto scroll-lined">
          <div>
            <label htmlFor="st-adjust-type" className="label">Adjustment type</label>
            <GlassSelect
              id="st-adjust-type"
              value={type}
              onChange={(v) => setType(v as typeof type)}
              ariaLabel="Adjustment type"
              options={[
                { value: "stocktake", label: "Stock take (physical count)" },
                { value: "manual", label: "Manual adjustment" },
                { value: "correction", label: "Correction (data fix)" },
              ]}
              className="input mt-1 select-glass"
            />
          </div>
          <div>
            <span id="st-adjust-mode-label" className="label">Mode</span>
            <div role="group" aria-labelledby="st-adjust-mode-label" className="flex items-center gap-1 border rounded-md p-0.5 mt-1">
              <button
                onClick={() => {
                  setMode("set");
                  setValue(item.stock);
                }}
                className={cn(
                  "flex-1 h-9 rounded text-xs font-semibold",
                  mode === "set" ? "bg-ink text-paper" : "text-ink-mute"
                )}
              >
                Set to
              </button>
              <button
                onClick={() => {
                  setMode("add");
                  setValue(0);
                }}
                className={cn(
                  "flex-1 h-9 rounded text-xs font-semibold",
                  mode === "add" ? "bg-ink text-paper" : "text-ink-mute"
                )}
              >
                Adjust by
              </button>
            </div>
          </div>
          <div>
            <label htmlFor="st-adjust-value" className="label">
              {mode === "set" ? "New stock level" : "Change (\u00b1)"}
            </label>
            <input
              id="st-adjust-value"
              type="number"
              step="0.001"
              value={value}
              onChange={(e) => setValue(Number(e.target.value))}
              className="input mt-1 num text-right"
            />
          </div>
          <div>
            <label htmlFor="st-adjust-date" className="label">Adjustment date</label>
            <GlassDatePicker
              id="st-adjust-date"
              value={date}
              onChange={setDate}
              ariaLabel="Adjustment date"
              className="input mt-1 select-glass"
            />
          </div>
          <div>
            <label htmlFor="st-adjust-reason" className="label">Reason (optional)</label>
            <input
              id="st-adjust-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="input mt-1"
              placeholder="e.g. Damaged in transit, physical count"
            />
          </div>
          <div className="paper-card p-3 bg-paper/50 space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-ink-mute">Was</span>
              <span className="num">{item.stock} {item.baseUnit}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-ink-mute">Change</span>
              <span
                className={cn(
                  "num font-semibold",
                  delta > 0 && "text-success",
                  delta < 0 && "text-danger"
                )}
              >
                {delta > 0 ? "+" : ""}
                {delta}
              </span>
            </div>
            <div className="flex justify-between font-bold border-t pt-1">
              <span>New</span>
              <span className="num">{newStock} {item.baseUnit}</span>
            </div>
          </div>
        </div>
        <div className="p-3 sm:p-4 border-t flex justify-end gap-1.5 sm:gap-2 shrink-0">
          <button onClick={onClose} className="btn btn-outline">Cancel</button>
          <button onClick={submit} disabled={create.isPending} className="btn btn-primary">
            <Plus className="w-4 h-4" />
            {create.isPending ? "Saving..." : "Record adjustment"}
          </button>
        </div>
      </div>
    </div>
  );
}
