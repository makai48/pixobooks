import type { Item, POLine } from "@/types";
import { tracksStock } from "@/lib/itemKind";

/**
 * Suggested reorders: what to buy next, grouped by the supplier that supplies it.
 *
 * An item is short when its stock is at or below its low-stock threshold. The
 * suggested quantity tops the item back up to twice the threshold (one buffer
 * on top of the alert level), never less than one unit. The suggestion is a
 * draft, not an order: cost and unit still come from the item and can be
 * edited in the PO editor before saving.
 */

export type ReorderSuggestion = {
  item: Item;
  /** Quantity to order, in the purchase unit. */
  qty: number;
  /** How far below the threshold the item is (0 when exactly at it). */
  shortfall: number;
};

export type ReorderGroup = {
  key: string;
  supplierId: string | null;
  supplierName: string;
  lines: POLine[];
  suggestions: ReorderSuggestion[];
};

const NO_SUPPLIER = "No preferred supplier";

const roundQty = (qty: number, allowDecimal: boolean) =>
  allowDecimal ? Math.round(qty * 100) / 100 : Math.ceil(qty);

export function suggestReorders(items: Item[]): ReorderGroup[] {
  const groups = new Map<string, ReorderGroup>();

  for (const item of items) {
    // Never suggest buying more of a deactivated item.
    if (!tracksStock(item) || item.canPurchase === false || item.active === false) continue;
    const threshold = item.lowStockThreshold ?? 10;
    if (threshold <= 0 || item.stock > threshold) continue;

    const shortfall = Math.max(0, threshold - item.stock);
    const qty = roundQty(
      Math.max(threshold * 2 - item.stock, 1),
      !!item.allowDecimalQty,
    );
    if (qty <= 0) continue;

    const supplierId = item.preferredSupplierId ?? null;
    const supplierName = item.preferredSupplierName?.trim() || NO_SUPPLIER;
    const key = supplierId || `name:${supplierName}`;
    const group =
      groups.get(key) ??
      ({
        key,
        supplierId,
        supplierName,
        lines: [],
        suggestions: [],
      } satisfies ReorderGroup);

    group.suggestions.push({ item, qty, shortfall });
    group.lines.push({
      materialId: item.id,
      name: item.name,
      qty,
      unitCost: item.cost || 0,
      unit: item.purchaseUnit || item.baseUnit,
    });
    groups.set(key, group);
  }

  // Real suppliers first (so a one-click PO can carry a vendor), then the
  // items nobody supplies yet, each group's lines heaviest first.
  return [...groups.values()]
    .map((g) => ({
      ...g,
      suggestions: [...g.suggestions].sort((a, b) => b.shortfall - a.shortfall),
    }))
    .sort((a, b) => {
      if (a.supplierId === null && b.supplierId !== null) return 1;
      if (b.supplierId === null && a.supplierId !== null) return -1;
      return a.supplierName.localeCompare(b.supplierName);
    });
}

/** The vendor to prefill in the PO editor: blank when the group has none. */
export function reorderVendor(group: ReorderGroup): string {
  return group.supplierName === NO_SUPPLIER ? "" : group.supplierName;
}
