import { convertPrice } from "@/lib/uom";
import type { Item, UnitConversion, Uom } from "@/types";

/**
 * Returns an item's stored cost expressed per the UOM selected on a PO line.
 * The stored cost is normally per costUom/baseUnit; buyers may still override
 * the returned value in the editor when a supplier quotes differently.
 */
export function purchaseUnitCost(
  item: Pick<Item, "cost" | "costUom" | "baseUnit">,
  unit: string,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[],
  uoms: Pick<Uom, "code" | "discrete">[] = [],
): number {
  const from = item.costUom || item.baseUnit;
  const converted = convertPrice(item.cost, from, unit, conversions, uoms);
  if (!converted.ok) return item.cost;
  return Math.round(converted.value * 100) / 100;
}
