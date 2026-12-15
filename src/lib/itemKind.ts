/**
 * What kind of thing an item is, and whether it can hold stock.
 *
 * `productCategory` is the business meaning ("goods" | "service" | "kit");
 * `itemType` is the stock behaviour. They are independent, so a service is
 * stored with a stock-bearing `itemType` ("ready") but must never be treated as
 * stocked. These helpers are the single source of truth for that rule - use
 * them instead of comparing `itemType` directly.
 */

export type ItemKindFields = {
  productCategory?: string | null;
  itemType?: string | null;
  active?: boolean | null;
};

/**
 * A deactivated item keeps its row, stock and history but must never be
 * offered for a new transaction or count. A missing flag (legacy row or a
 * database where the column has not been added yet) reads as active.
 */
export function isActiveItem(item: ItemKindFields | null | undefined): boolean {
  return item?.active !== false;
}

/**
 * A service is billed work: labour, a session, a project.
 * It is never stocked and never costed (see `ProductCategory` in types).
 */
export function isServiceItem(item: ItemKindFields | null | undefined): boolean {
  return item?.productCategory === "service";
}

/**
 * True when the item participates in inventory quantity and valuation:
 * not a service, and a stock-bearing item type (material, intermediate or
 * ready). Products are manufactured from a BOM and tracked separately.
 */
export function tracksStock(item: ItemKindFields | null | undefined): boolean {
  if (!item || isServiceItem(item)) return false;
  return (
    item.itemType === "material" ||
    item.itemType === "intermediate" ||
    item.itemType === "ready"
  );
}
