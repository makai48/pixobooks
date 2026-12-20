import { lazy, Suspense, useMemo, useState } from "react";
import {
  Plus,
  Search,
  Edit3,
  Trash2,
  Copy,
  AlertTriangle,
  Package,
  Power,
} from "lucide-react";
// Item image column removed from list views by design — images remain in ItemModal edit view.
import { toast } from "sonner";
import { useItems, useDeleteItem, useSeedSampleData, useSetItemActive } from "@/hooks/useItems";
import { useUnitConversions } from "@/hooks/useUnitConversions";
import { useUoms } from "@/hooks/useUoms";
import {
  useStockSharingConfig,
  useStockSharingMappings,
} from "@/hooks/useStockSharing";
import { useShopSettings } from "@/hooks/useShopSettings";
import { useAuth } from "@/hooks/useAuth";
import { cn, formatCurrency, formatMoney, formatQuantity, toErrorMessage } from "@/lib/utils";
import { computeItemCost, producibleFromBOM } from "@/lib/pos";
import { marginPercent, saleUnitCost } from "@/lib/itemPricing";
import { stockInSaleUnit } from "@/lib/stockDisplay";
import { isActiveItem, tracksStock } from "@/lib/itemKind";
import { ITEM_TYPE_META, type Item, type ItemType } from "@/types";
import BarcodeScanButton from "@/components/common/BarcodeScanButton";
import GlassSelect from "@/components/ui/GlassSelect";
import MoneyText from "@/components/ui/MoneyText";
import QueryErrorState from "@/components/common/QueryErrorState";
import StatCard from "@/components/ui/StatCard";

type Tab = "all" | ItemType | "low";

type StatusFilter = "active" | "inactive" | "all";

const ItemModal = lazy(
  () => import("@/components/features/inventory/ItemModal"),
);

const TYPE_SHORT: Record<ItemType, string> = {
  product: "PROD",
  ready: "READY",
  material: "MATL",
  intermediate: "INTM",
};

export default function Inventory() {
  const { can, canViewCosts } = useAuth();
  const canEdit = can("inventory.edit");
  const { data: items = [], isLoading, isError, error, refetch } = useItems();
  const { data: settings } = useShopSettings();
  // Needed to read a cost stored in one unit against a price in another.
  const { data: conversions = [] } = useUnitConversions();
  const { data: uoms = [] } = useUoms();
  const { data: sharingMappings = [] } = useStockSharingMappings();
  const { data: sharingConfig } = useStockSharingConfig();
  const activeSharingMappings =
    sharingConfig?.enabled === false ? [] : sharingMappings;

  /** The item's cost in its SELLING unit - the only figure comparable with the price. */
  const costInSaleUnit = (it: Item): number => {
    const raw = computeItemCost(it, items, conversions, uoms);
    // A kit's total is already per produced unit.
    if (it.bom && it.bom.length > 0) return raw;
    return saleUnitCost({
      cost: raw,
      costUom: it.costUom,
      saleUom: it.priceUom || it.saleUnit,
      fallbackUom: it.baseUnit,
      conversions,
      uoms,
    });
  };
  const del = useDeleteItem();
  const setItemActive = useSetItemActive();
  const seed = useSeedSampleData();

  const [q, setQ] = useState("");
  const [tab, setTab] = useState<Tab>("all");
  const [supplierFilter, setSupplierFilter] = useState("");
  // Deactivated items leave the working catalog but stay reachable here so
  // they can be reactivated; defaulting to Active keeps the register/day
  // counts about what the shop can actually sell and buy.
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("active");
  const [modalOpen, setModalOpen] = useState(false);
  const [editItem, setEditItem] = useState<Item | null>(null);
  /** When set, ItemModal is opened as a new item pre-filled with this
   *  item's fields. Kept separate from `editItem` so the modal can tell
   *  the difference between edit vs clone and the save path treats it
   *  as a fresh insert. */
  const [cloneFrom, setCloneFrom] = useState<Item | null>(null);

  const filtered = useMemo(() => {
    return items.filter((i) => {
      const query = q.toLowerCase();
      const matchQ =
        !query ||
        i.name.toLowerCase().includes(query) ||
        i.sku.toLowerCase().includes(query) ||
        (i.barcode || "").toLowerCase().includes(query);
      let matchTab = false;
      if (tab === "all") matchTab = true;
      else if (tab === "low")
        matchTab =
          (i.itemType === "material" || i.itemType === "intermediate") &&
          i.stock <= (i.lowStockThreshold ?? 10);
      else matchTab = i.itemType === tab;
      const matchSupplier =
        !supplierFilter ||
        (i.suppliers || []).some((s) => s.name === supplierFilter) ||
        i.preferredSupplierName === supplierFilter;
      const matchStatus =
        statusFilter === "all" ||
        (statusFilter === "active" ? isActiveItem(i) : !isActiveItem(i));
      return matchQ && matchTab && matchSupplier && matchStatus;
    });
  }, [items, q, tab, supplierFilter, statusFilter]);

  const statusItems = useMemo(
    () =>
      items.filter(
        (i) =>
          statusFilter === "all" ||
          (statusFilter === "active" ? isActiveItem(i) : !isActiveItem(i))
      ),
    [items, statusFilter]
  );

  /** Every supplier named on an item (any listed supplier or the preferred
   *  one), so the dropdown can only offer values that can match something. */
  const supplierOptions = useMemo(() => {
    const names = new Set<string>();
    for (const i of items) {
      for (const s of i.suppliers || []) if (s.name) names.add(s.name);
      if (i.preferredSupplierName) names.add(i.preferredSupplierName);
    }
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [items]);

  const stats = useMemo(() => {
    // Headline counts and value describe the working (active) catalog:
    // deactivated lines must not inflate low-stock or inventory value.
    const activeItems = items.filter(isActiveItem);
    const products = activeItems.filter((i) => i.itemType === "product").length;
    const ready = activeItems.filter((i) => i.itemType === "ready").length;
    const materials = activeItems.filter((i) => i.itemType === "material").length;
    const intermediate = activeItems.filter((i) => i.itemType === "intermediate").length;
    const stocked = activeItems.filter((i) => tracksStock(i));
    const invValue = stocked.reduce((s, m) => s + m.stock * m.cost, 0);
    const low = stocked.filter(
      (m) => m.stock <= (m.lowStockThreshold ?? 10)
    ).length;
    return { products, ready, materials, intermediate, invValue, low };
  }, [items]);

  const openNew = () => {
    setEditItem(null);
    setCloneFrom(null);
    setModalOpen(true);
  };

  const openEdit = (i: Item) => {
    setEditItem(i);
    setCloneFrom(null);
    setModalOpen(true);
  };

  const openClone = (i: Item) => {
    setEditItem(null);
    setCloneFrom(i);
    setModalOpen(true);
  };

  const closeModal = () => {
    setModalOpen(false);
    setEditItem(null);
    setCloneFrom(null);
  };

  /** Deactivate (default direction) confirms first and names any stock it
   *  still holds; reactivate is one click. The same toggle lives in the
   *  item form's Active Channels, which is the phone path (the dense mobile
   *  row has no room for a third icon button). */
  const toggleActive = (i: Item) => {
    const target = !isActiveItem(i);
    if (
      !target &&
      !confirm(
        `Deactivate "${i.name}"?\n\nIt will be hidden from the POS, purchase orders and picking lists. Its stock and history stay intact.${
          i.stock > 0
            ? `\n\nIt still holds ${formatQuantity(i.stock)} ${i.baseUnit}.`
            : ""
        }`
      )
    )
      return;
    setItemActive.mutate(
      { id: i.id, active: target },
      {
        onSuccess: () =>
          toast.success(target ? `${i.name} reactivated` : `${i.name} deactivated`),
        onError: (e) => toast.error(toErrorMessage(e, "Could not update the item")),
      }
    );
  };

  const remove = (i: Item) => {
    if (
      !confirm(
        `Delete "${i.name}"?\n\nItems with stock history cannot be deleted. Deactivate this item instead so its audit trail remains reversible.`
      )
    )
      return;
    del.mutate(i.id, {
      onSuccess: () => toast.success(`Deleted ${i.name}`),
      onError: (e) => toast.error(toErrorMessage(e, "Delete failed")),
    });
  };

  const money = (n: number) => formatMoney(n, settings?.currency);

  return (
    <div className="p-2.5 md:p-6 space-y-2 md:space-y-4">
      {/* Sticky mobile header: stats + filters + count stay pinned while
          the ledger scrolls beneath. Desktop keeps the normal flow. */}
      <div className="space-y-2 md:space-y-4 max-md:sticky max-md:top-0 max-md:z-20 max-md:-mx-2.5 max-md:-mt-2.5 max-md:px-2.5 max-md:pt-2.5 max-md:pb-2.5 max-md:bg-paper max-md:border-b max-md:border-line">
      <div className="grid grid-cols-4 gap-1.5 md:gap-3">
        <StatCard label="Products" value={String(stats.products)} fill="brand" />
        <StatCard label="Ready" value={String(stats.ready)} fill="success" />
        <StatCard
          label="Materials"
          value={String(stats.materials + stats.intermediate)}
          fill="cyan"
        />
        <StatCard
          label="Low stock"
          value={String(stats.low)}
          fill={stats.low > 0 ? "danger" : "ink"}
        />
      </div>

      {canViewCosts && (
      <div className="paper-card surface-ink px-2.5 md:px-4 py-1.5 md:py-2.5 hidden md:flex items-center justify-between gap-2 min-w-0">
        <div className="text-[7px] md:text-[11px] uppercase tracking-wide md:tracking-widest leading-none min-w-0 truncate">
          Inventory value on hand
        </div>
        <div
          className="font-display font-bold num text-[12px] md:text-[clamp(1rem,5.5vw,1.5rem)] leading-tight shrink-0 text-right"
          title={formatCurrency(stats.invValue, settings?.currency)}
        >
          {money(stats.invValue)}
        </div>
      </div>
      )}

      <div className="hidden md:flex items-center gap-1 overflow-x-auto scrollbar-none">
        <span className="label text-[8px] md:text-[9px] text-ink-mute mr-0.5 shrink-0">Type</span>
        {(
          [
            ["all", "All"],
            ["product", "Products"],
            ["ready", "Ready"],
            ["material", "Materials"],
            ["intermediate", "Intermediate"],
            ["low", "Low stock"],
          ] as [Tab, string][]
        ).map(([k, label]) => (
          <button
            key={k}
            onClick={() => setTab(k)}
            className={cn(
              "chip border px-2 h-6 text-[9px] md:text-[10px] whitespace-nowrap shrink-0 transition",
              tab === k ? "bg-ink text-paper border-ink" : "border-line hover:border-ink"
            )}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="paper-card p-2.5 md:p-4 flex flex-wrap items-center gap-x-1.5 gap-y-1.5 md:gap-3">
        <div className="relative flex-1 min-w-[100px] md:min-w-0">
          <Search className="w-3.5 h-3.5 md:w-4 md:h-4 absolute left-2 md:left-3 top-1/2 -translate-y-1/2 text-ink-mute pointer-events-none" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search SKU, name, or barcode"
            aria-label="Search inventory"
            className="input input-sm pl-7 pr-10 md:pl-9"
          />
          <BarcodeScanButton
            onScan={(code) => setQ(code)}
            label="Scan barcode into inventory search"
            className="absolute right-0.5 top-1/2 -translate-y-1/2"
          />
        </div>
        <GlassSelect
          id="inv-type"
          value={tab}
          onChange={(v) => setTab(v as Tab)}
          ariaLabel="Filter by stock type"
          options={[
            { value: "all", label: "All types" },
            { value: "product", label: "Products" },
            { value: "ready", label: "Ready" },
            { value: "material", label: "Materials" },
            { value: "intermediate", label: "Intermediate" },
            { value: "low", label: "Low stock" },
          ]}
          className="input input-sm select-glass max-md:px-1.5 md:hidden"
        />
        <GlassSelect
          id="inv-supplier"
          value={supplierFilter}
          onChange={setSupplierFilter}
          ariaLabel="Filter by supplier"
          options={[
            { value: "", label: "All suppliers" },
            ...supplierOptions.map((s) => ({ value: s, label: s })),
          ]}
          className="input input-sm select-glass max-md:px-1.5"
        />
        <GlassSelect
          id="inv-status"
          value={statusFilter}
          onChange={(v) => setStatusFilter(v as StatusFilter)}
          ariaLabel="Filter by item status"
          options={[
            { value: "active", label: "Active items" },
            { value: "inactive", label: "Inactive items" },
            { value: "all", label: "All items" },
          ]}
          className="input input-sm select-glass max-md:px-1.5"
        />
        {canEdit && (
          <button onClick={openNew} className="btn btn-primary btn-sm shrink-0">
            <Plus className="w-3.5 h-3.5 md:w-4 md:h-4" />
            <span className="hidden sm:inline">New item</span>
            <span className="sm:hidden">New</span>
          </button>
        )}
      </div>

      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="text-[10px] md:text-xs text-ink-mute inline-flex items-center gap-1.5 md:gap-2">
          <Package className="w-3 h-3 md:w-3.5 md:h-3.5 shrink-0" />
          {filtered.length} of {statusItems.length}{" "}
          <span className="md:hidden">{canEdit ? "items · tap to edit" : "items"}</span>
          <span className="hidden md:inline">
            {canEdit ? "items · tap a row to edit" : "items"}
          </span>
        </div>
        <div
          className="md:hidden num font-display font-bold text-[14.6px] leading-tight shrink-0 pr-2"
          title={formatCurrency(stats.invValue, settings?.currency)}
        >
          <MoneyText value={formatCurrency(stats.invValue, settings?.currency)} />
        </div>
      </div>
      </div>

      {isLoading ? (
        <div className="paper-card p-6 md:p-10 text-center text-ink-mute">Loading...</div>
      ) : isError && items.length === 0 ? (
        <QueryErrorState
          error={error}
          onRetry={() => refetch()}
          title="Inventory could not be loaded"
        />
      ) : items.length === 0 ? (
        <div className="paper-card p-6 md:p-10 text-center">
          <div className="font-display font-bold text-lg">Empty catalog</div>
          <p className="text-ink-mute text-sm mt-1">
             Add items manually or load starter business data.
          </p>
          <div className="mt-4 flex flex-col md:flex-row justify-center gap-2">
            <button className="btn btn-outline" onClick={openNew}>
              <Plus className="w-4 h-4" /> Add first item
            </button>
            <button
              disabled={seed.isPending}
              className="btn btn-primary"
              onClick={() =>
                seed.mutate(undefined, {
                  onSuccess: () => toast.success("Sample data loaded"),
                })
              }
            >
              {seed.isPending ? "Loading..." : "Load sample data"}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Desktop table */}
          <div className="hidden md:block paper-card overflow-hidden">
            <div className="overflow-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] uppercase tracking-widest text-ink-mute bg-paper/60">
                    <th className="p-3 pl-5 w-[4%]"></th>
                    <th className="p-3 w-[24%]">Item</th>
                    <th className="p-3 w-[9%]">Type</th>
                    <th className="p-3 w-[13%]">SKU / Barcode</th>
                    <th className="p-3 w-[11%]">Category</th>
                    <th className="p-3 text-right w-[10%]">Stock</th>
                    {canViewCosts && (
                      <th className="p-3 text-right w-[8%]">Cost</th>
                    )}
                    <th className="p-3 text-right w-[8%]">Price</th>
                    {canViewCosts && (
                      <th className="p-3 text-right w-[5%]">Margin</th>
                    )}
                    <th className="p-3 text-right pr-5 w-[4%]">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((it) => {
                    const rawCost = computeItemCost(it, items, conversions, uoms);
                    const cost = costInSaleUnit(it);
                    const margin = marginPercent(it.price, cost);
                    const meta = ITEM_TYPE_META[it.itemType];
                    const stocked = tracksStock(it);
                    const low = stocked && it.stock <= (it.lowStockThreshold ?? 10);
                    // For products, remaining stock = BOM-limited producible qty.
                    const isProductWithBom =
                      it.itemType === "product" && !!it.bom && it.bom.length > 0;
                    const producible = isProductWithBom
                      ? producibleFromBOM(it, items, activeSharingMappings, conversions, uoms)
                      : { qty: 0 };
                    // On-hand in the unit the shop sells in, remainder in base.
                    const stockView = stocked
                      ? stockInSaleUnit({
                          stock: it.stock,
                          saleUom: it.saleUnit,
                          baseUom: it.baseUnit,
                          conversions,
                          uoms,
                        })
                      : null;
                    return (
                      <tr key={it.id} className="border-t hover:bg-paper/40">
                        <td className="p-3 pl-5">
                          <div className="w-9 h-9 rounded-md overflow-hidden bg-paper border flex items-center justify-center shrink-0">
                            {it.imageUrl ? (
                              <img
                                src={it.imageUrl}
                                alt={it.name}
                                className="w-full h-full object-cover"
                                onError={(e) => {
                                  (e.target as HTMLImageElement).style.display = "none";
                                }}
                              />
                            ) : (
                              <Package className="w-4 h-4 text-ink-mute" />
                            )}
                          </div>
                        </td>
                        <td className="p-3">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <div className="font-semibold truncate">{it.name}</div>
                              {!isActiveItem(it) && (
                                <span className="chip shrink-0 border border-danger/30 bg-danger/10 text-danger">
                                  Inactive
                                </span>
                              )}
                            </div>
                            {it.bom && it.bom.length > 0 && (
                              <div className="text-[11px] text-ink-mute">
                                BOM · {it.bom.length} material
                                {it.bom.length !== 1 ? "s" : ""}
                              </div>
                            )}
                          </div>
                        </td>
                        <td className="p-3">
                          <span className={cn("chip", meta.color)}>{meta.short}</span>
                        </td>
                        <td className="p-3">
                          <div className="num text-xs">{it.sku}</div>
                          {it.barcode && (
                            <div className="num text-xs text-ink-mute">{it.barcode}</div>
                          )}
                        </td>
                        <td className="p-3">
                          <span className="chip bg-ink/5 border">{it.category}</span>
                        </td>
                        <td className="p-3 text-right num">
                          {stockView ? (
                            <span className={cn(low && "text-danger font-semibold")}>
                              {`${formatQuantity(stockView.whole)} ${stockView.unit}`}
                              {stockView.remainder > 0 && (
                                <span className="block text-[10px] text-ink-mute font-normal">
                                  {`${formatQuantity(stockView.remainder)} ${stockView.remainderUnit}`}
                                </span>
                              )}
                            </span>
                          ) : isProductWithBom ? (
                            <span className={cn(producible.qty === 0 && "text-warning-ink font-semibold")}>
                              {`${formatQuantity(producible.qty)} ${it.baseUnit}`}
                            </span>
                          ) : (
                            <span className="text-ink-mute">Made to order</span>
                          )}
                          {low && (
                            <div className="inline-flex items-center gap-1 text-[11px] text-danger">
                              <AlertTriangle className="w-3 h-3" /> Low
                            </div>
                          )}
                          {isProductWithBom && (
                            <div className="text-[10px] text-ink-mute uppercase tracking-wider">
                              {producible.limiting
                                ? `Limit: ${producible.limiting.name}`
                                : "From BOM"}
                            </div>
                          )}
                        </td>
                        {canViewCosts && (
                          <td
                            className="p-3 text-right num"
                            title={
                              cost !== rawCost
                                ? `Stored: ${formatCurrency(rawCost, settings?.currency)} per ${it.costUom || it.baseUnit}`
                                : undefined
                            }
                          >
                            {formatCurrency(cost, settings?.currency)}
                          </td>
                        )}
                        <td className="p-3 text-right num font-semibold">
                          {meta.sellable ? formatCurrency(it.price, settings?.currency) : "—"}
                        </td>
                        {canViewCosts && (
                          <td className="p-3 text-right num">
                            {it.price > 0 ? `${margin.toFixed(2)}%` : "-"}
                          </td>
                        )}
                        <td className="p-3 pr-5 text-right">
                          <div className="flex justify-end gap-1">
                            {can("inventory.edit") && (
                              <button
                                onClick={() => openEdit(it)}
                                className="btn btn-ghost h-8 w-8 p-0"
                                title="Edit item"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                            )}
                            {(can("inventory.clone") || can("inventory.edit")) && (
                              <button
                                onClick={() => openClone(it)}
                                className="btn btn-ghost h-8 w-8 p-0"
                                title="Clone item (duplicate as a new variant)"
                              >
                                <Copy className="w-4 h-4" />
                              </button>
                            )}
                            {can("inventory.edit") && (
                              <button
                                onClick={() => toggleActive(it)}
                                className={cn(
                                  "btn btn-ghost h-8 w-8 p-0",
                                  !isActiveItem(it) && "text-success"
                                )}
                                title={
                                  isActiveItem(it) ? "Deactivate item" : "Reactivate item"
                                }
                                aria-label={
                                  isActiveItem(it)
                                    ? `Deactivate ${it.name}`
                                    : `Reactivate ${it.name}`
                                }
                              >
                                <Power className="w-4 h-4" />
                              </button>
                            )}
                            {can("inventory.delete") && (
                              <button
                                onClick={() => remove(it)}
                                className="btn btn-ghost h-8 w-8 p-0 text-danger"
                                title="Delete item"
                                aria-label={`Delete ${it.name}`}
                              >
                                <Trash2 className="w-4 h-4" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filtered.length === 0 && (
                    <tr>
                      <td colSpan={10} className="p-10 text-center text-ink-mute">
                        {/* colspan matches 10 visible columns */}
                        No items match.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Mobile ledger — single dense row per item, pinned height */}
          <div className="md:hidden">
            {filtered.length === 0 ? (
              <div className="paper-card p-6 text-center text-ink-mute text-[11px]">No items match.</div>
            ) : (
              <div className="paper-card overflow-hidden divide-y">
                {filtered.map((it) => {
                  const cost = costInSaleUnit(it);
                  const meta = ITEM_TYPE_META[it.itemType];
                  const stocked = tracksStock(it);
                  const low = stocked && it.stock <= (it.lowStockThreshold ?? 10);
                  const isProductWithBom =
                    it.itemType === "product" && !!it.bom && it.bom.length > 0;
                  const producible = isProductWithBom
                    ? producibleFromBOM(it, items, activeSharingMappings, conversions, uoms)
                    : { qty: 0 };
                  const stockView = stockInSaleUnit({
                    stock: it.stock,
                    saleUom: it.saleUnit,
                    baseUom: it.baseUnit,
                    conversions,
                    uoms,
                  });
                  const stockText = stocked
                    ? `${formatQuantity(stockView.whole)} ${stockView.unit}${
                        stockView.remainder > 0
                          ? ` · ${formatQuantity(stockView.remainder)} ${stockView.remainderUnit}`
                          : ""
                      }`
                    : isProductWithBom
                    ? `${formatQuantity(producible.qty)} ${it.baseUnit}`
                    : "—";
                  // Non-sellable rows only carry a cost - withhold it unless
                  // the user is cleared for cost data.
                  const amount = meta.sellable ? it.price : canViewCosts ? cost : null;
                  return (
                    <div key={it.id} className="flex items-center h-[34px] text-[11px] leading-tight">
                      <button
                        onClick={canEdit ? () => openEdit(it) : undefined}
                        className={cn(
                          "flex-1 h-full min-w-0 px-2 flex flex-col justify-center gap-[3px] text-left transition",
                          canEdit && "hover:bg-paper/50"
                        )}
                        aria-label={canEdit ? `Edit ${it.name}` : it.name}
                        title={`${it.name} · ${it.sku}`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={cn(
                              "shrink-0 rounded-full border px-1 py-px text-[8px] uppercase tracking-wide font-bold leading-none",
                              meta.color
                            )}
                          >
                            {TYPE_SHORT[it.itemType]}
                          </span>
                          <span className="flex-1 min-w-0 truncate font-medium">{it.name}</span>
                          {!isActiveItem(it) && (
                            <span className="shrink-0 text-[8px] font-bold uppercase tracking-wide text-danger">
                              Inactive
                            </span>
                          )}
                          {amount != null && (
                            <span
                              className="num font-bold shrink-0"
                              title={meta.sellable ? "Selling price" : "Unit cost"}
                            >
                              {money(amount)}
                            </span>
                          )}
                        </span>
                        <span className="flex items-center gap-1 min-w-0 text-[9px] text-ink-mute leading-none">
                          <span className="num shrink-0">{it.sku}</span>
                          <span className="shrink-0">·</span>
                          <span className="truncate">{it.category}</span>
                          <span
                            className={cn(
                              "num ml-auto shrink-0",
                              low && "text-danger font-bold",
                              isProductWithBom && producible.qty === 0 && "text-warning-ink font-bold"
                            )}
                          >
                            {stockText}
                          </span>
                        </span>
                      </button>
                      {(can("inventory.clone") || can("inventory.edit")) && (
                        <button
                          onClick={() => openClone(it)}
                          className="w-6 h-full inline-flex items-center justify-center text-ink-mute hover:bg-ink/5 transition shrink-0"
                          title="Clone item"
                          aria-label={`Clone ${it.name}`}
                        >
                          <Copy className="w-3 h-3" />
                        </button>
                      )}
                      {can("inventory.delete") && (
                        <button
                          onClick={() => remove(it)}
                          className="w-6 h-full inline-flex items-center justify-center text-danger hover:bg-danger/10 transition shrink-0"
                          title="Delete item"
                          aria-label={`Delete ${it.name}`}
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}

      {modalOpen && (
        <Suspense fallback={null}>
          <ItemModal item={editItem} cloneFrom={cloneFrom} onClose={closeModal} />
        </Suspense>
      )}
    </div>
  );
}
