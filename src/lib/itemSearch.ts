import type { Item } from "@/types";

/**
 * One "find this item" rule for every register that lists items or item
 * lines: match the item's name, SKU, barcode and category (case-insensitive,
 * surrounding whitespace ignored). Empty query matches everything, so
 * callers can apply it unconditionally. Extra names (a PO line's snapshot
 * name, a purchase-history row's item name) can be folded in via
 * `extraText` so history stays findable after an item is renamed.
 */
export function itemMatchesQuery(
  item: Pick<Item, "name" | "sku" | "barcode" | "category"> | null | undefined,
  query: string,
  extraText?: string | null,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    item?.name,
    item?.sku,
    item?.barcode,
    item?.category,
    extraText ?? null,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return haystack.includes(needle);
}
