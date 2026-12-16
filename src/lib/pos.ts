import type {
  Item,
  SaleLine,
  Settings,
  StockSharingMapping,
  UnitConversion,
} from "@/types";
import { saleUnitCost } from "@/lib/itemPricing";
import { availableStockWithSharing } from "@/lib/stockSharing";

export function computeItemCost(
  item: Item,
  allItems: Item[],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = [],
): number {
  if (item.bom && item.bom.length > 0) {
    return item.bom.reduce((sum, line) => {
      const mat = allItems.find((i) => i.id === line.materialId);
      if (!mat) return sum;
      // The BOM quantity may be stated in a non-base unit ("1 page" of
      // sheet-based paper, "1 ream"): cost it in the material's base
      // unit, exactly as consumption does — raw qty here understated
      // ream-stated lines by the conversion factor.
      const baseQty = toBaseQty(Number(line.qty) || 0, line.unit, mat, conversions, uoms);
      return sum + mat.cost * baseQty;
    }, 0);
  }
  return item.cost || 0;
}

export type Totals = {
  subtotal: number;
  lineDiscountTotal: number;
  orderDiscountValue: number;
  tax: number;
  total: number;
};

export function maxLoyaltyRedeemPoints(
  lines: SaleLine[],
  orderDiscountPct: number,
  loyalty: Settings["loyalty"],
): number {
  const dollarPerPoint = Number(loyalty.dollarPerPoint || 0);
  if (!loyalty.enabled || !(dollarPerPoint > 0)) return 0;
  const subtotal = lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  const lineDiscount = lines.reduce(
    (s, l) => s + l.qty * l.unitPrice * (l.discountPct / 100),
    0,
  );
  const afterLine = Math.max(0, subtotal - lineDiscount);
  const orderValue =
    afterLine * Math.max(0, Math.min(100, orderDiscountPct)) / 100;
  return Math.max(
    0,
    Math.floor(Math.max(0, afterLine - orderValue) / dollarPerPoint),
  );
}

export function computeTotals(
  lines: SaleLine[],
  orderDiscountPct: number,
  settings: Pick<Settings, "taxRate">,
  loyaltyRedeemValue = 0
): Totals {
  const subtotal = lines.reduce((s, l) => s + l.qty * l.unitPrice, 0);
  const lineDiscountTotal = lines.reduce(
    (s, l) => s + l.qty * l.unitPrice * (l.discountPct / 100),
    0
  );
  const afterLine = subtotal - lineDiscountTotal;
  const orderDiscountValue = afterLine * (orderDiscountPct / 100);
  const afterDiscounts = Math.max(0, afterLine - orderDiscountValue - loyaltyRedeemValue);
  const tax = afterDiscounts * (settings.taxRate / 100);
  const total = afterDiscounts + tax;
  return { subtotal, lineDiscountTotal, orderDiscountValue, tax, total };
}

/**
 * Cost of a cart, with every item's cost read in the unit the line sells in.
 *
 * The stored cost is per base unit while `line.qty` is in the sale unit, so
 * multiplying them raw understated cost (and overstated profit) whenever the
 * two differ - a pack of 20 sold as one pack booked a twentieth of its cost.
 */
export function computeCartCost(
  lines: SaleLine[],
  allItems: Item[],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: NonNullable<Parameters<typeof saleUnitCost>[0]["uoms"]> = []
): number {
  return lines.reduce((sum, line) => {
    const it = allItems.find((i) => i.id === line.itemId);
    if (!it) return sum;
    const raw = computeItemCost(it, allItems, conversions, uoms);
    if (it.bom && it.bom.length > 0) {
      // BOM cost is per BASE unit of the product: a line rung in another
      // unit (e.g. per sheet against a per-page product) must be scaled
      // by its stamped factor (or the live conversion) before costing.
      const stamped = Number(line.unitFactor);
      const baseQty =
        Number.isFinite(stamped) && stamped > 0
          ? line.qty * stamped
          : toBaseQty(line.qty, line.unit, it, conversions, uoms);
      return sum + raw * baseQty;
    }
    const unitCost = saleUnitCost({
      cost: raw,
      costUom: it.costUom,
      saleUom: line.unit || it.saleUnit,
      fallbackUom: it.baseUnit,
      conversions,
      uoms,
      extraEdges: itemUnitEdges(it),
    });
    return sum + unitCost * line.qty;
  }, 0);
}

/**
 * Compute the maximum number of finished units producible from an
 * item's BOM given the current stock of each component.
 *
 *   For every BOM line:  possible = floor(materialStock / qtyRequired)
 *   The producible qty is the MINIMUM across all lines (limiting item).
 *   Returns 0 if any component is missing, out of stock, or insufficient.
 *   Never returns fractions or negatives. Prevents division-by-zero.
 */
/**
 * Convert a quantity expressed in some unit into an item's BASE unit:
 * the item's own unit ratios first, then the shop conversion table,
 * then same-category reference ratios - exactly the chain
 * `convertQuantity` resolves. Falls back to the raw quantity when no
 * conversion is configured (the pre-existing behaviour). Shared by
 * stock deltas, void restore and producible capacity so the three can
 * never disagree about what a BOM line consumes: a BOM line of
 * "1 page" against sheet-based paper needs 0.5, not 1.
 */
function toBaseQty(
  qty: number,
  fromUOM: string | undefined,
  mat: Item,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[],
  uoms: UomInfo[],
): number {
  const from = fromUOM || mat.baseUnit;
  if (normUom(from) === normUom(mat.baseUnit)) return qty;
  const edges = (mat.units || [])
    .filter((u) => Number.isFinite(u.ratio) && u.ratio > 0)
    .map((u) => ({ from: u.code, to: mat.baseUnit, factor: u.ratio }));
  return convertQuantity(qty, from, mat.baseUnit, conversions, edges, uoms)?.value ?? qty;
}

function itemUnitEdges(item: Item) {
  return (item.units || [])
    .filter((u) => Number.isFinite(u.ratio) && u.ratio > 0)
    .map((u) => ({ from: u.code, to: item.baseUnit, factor: u.ratio }));
}

/**
 * UOMs a cart line may be rung in: everything conversion can reach from
 * the item's sale unit (the price basis) — explicit conversion rows,
 * same-category reference ratios, or the item's own unit ratios — never
 * unrelated units. Sale unit first, then base, then the rest in
 * master-list order. Labels prefer the master UOM name.
 */
export function cartLineUnitOptions(
  item: Item,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = [],
): { code: string; label: string }[] {
  const edges = itemUnitEdges(item);
  const saleRaw = item.saleUnit || item.baseUnit || "";
  const sale = normUom(saleRaw);
  const base = normUom(item.baseUnit || "");
  const codes = new Set<string>();
  for (const start of [sale, base]) {
    if (!start) continue;
    for (const c of relatedUoms(start, conversions, edges, uoms)) codes.add(c);
  }
  if (sale) codes.add(sale);
  if (base) codes.add(base);
  // Only units reachable from the sale (price-basis) unit can be repriced
  // when rung. A base-only unit - sale and base in disconnected conversion
  // components on a legacy row - would otherwise switch the unit label
  // while silently keeping the sale unit's price.
  if (sale) {
    const reachable = new Set(relatedUoms(sale, conversions, edges, uoms));
    for (const c of [...codes]) {
      if (!reachable.has(c)) codes.delete(c);
    }
  }
  const labelFor = (code: string) =>
    (uoms.find((u) => normUom(u.code) === code) as (UomInfo & { name?: string }) | undefined)
      ?.name || code;
  // Codes stay normalised for comparison, but keep the stored casing for
  // the sale/base slots: POS compares an option code against the line's
  // raw unit (item.saleUnit) and unshifts a duplicate when they differ
  // only by case.
  const displayFor = new Map<string, string>();
  const remember = (raw: unknown) => {
    const code = normUom(raw);
    const text = String(raw ?? "").trim();
    if (code && text && !displayFor.has(code)) displayFor.set(code, text);
  };
  remember(saleRaw);
  remember(item.baseUnit);
  for (const u of uoms) remember(u.code);
  const ordered: string[] = [];
  for (const preferred of [sale, base]) {
    if (preferred && codes.has(preferred) && !ordered.includes(preferred)) {
      ordered.push(preferred);
    }
  }
  for (const u of uoms) {
    const code = normUom(u.code);
    if (codes.has(code) && !ordered.includes(code)) ordered.push(code);
  }
  for (const code of [...codes].sort()) {
    if (!ordered.includes(code)) ordered.push(code);
  }
  return ordered.map((code) => ({
    code: displayFor.get(code) ?? code,
    label: labelFor(code),
  }));
}

/**
 * The item's price re-expressed in a cart-line unit, converted from the
 * item's sale-unit price basis (never compounded from the line's current
 * price, so switching back and forth is stable). Null when the unit
 * cannot be priced from the item's price — callers keep the line as-is.
 */
export function priceForCartUnit(
  item: Item,
  unit: string,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = [],
): number | null {
  // Stored price is canonical per sale unit: ItemModal saves
  // priceUom := saleUnit with the entered price, and POS rings
  // item.price in saleUnit. A differing priceUom is an entry-unit label
  // only - converting from it would double-convert legacy rows.
  const from = item.saleUnit || item.baseUnit;
  if (!from || !unit) return null;
  const conv = convertPrice(
    item.price,
    from,
    unit,
    conversions,
    uoms,
    itemUnitEdges(item),
  );
  if (!conv.ok) return null;
  // No rounding: the exact quotient keeps a switch back to the sale unit
  // identical to item.price and qty x price equal to the basis-unit
  // total. Display formatting applies the shop's decimal places, and the
  // server recomputes totals from this same unit price (within its
  // half-last-place tolerance), so cents-rounding here only lost money.
  return conv.value;
}

export type ProducibleResult = {
  qty: number;                       // integer producible units
  limiting?: { materialId: string; name: string }; // limiting component if any
};
export function producibleFromBOM(
  item: Item,
  allItems: Item[],
  sharingMappings: StockSharingMapping[] = [],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = [],
): ProducibleResult {
  if (!item.bom || item.bom.length === 0) return { qty: 0 };
  let minQty = Number.POSITIVE_INFINITY;
  let limiting: { materialId: string; name: string } | undefined = undefined;
  for (const line of item.bom) {
    const need = Number(line.qty || 0);
    if (!(need > 0)) {
      // Invalid required qty → skip (treat as no requirement)
      continue;
    }
    const mat = allItems.find((i) => i.id === line.materialId);
    if (!mat) {
      return { qty: 0, limiting: { materialId: line.materialId, name: "Missing material" } };
    }
    const stock = availableStockWithSharing(mat.id, allItems, sharingMappings);
    // The BOM quantity may be expressed in a unit other than the
    // material's base (e.g. "1 page" of sheet-based paper = 0.5 sheet):
    // capacity must divide by the BASE-unit need, exactly as consumption
    // does, or a duplex product reads half its true page capacity.
    const needBase = toBaseQty(need, line.unit, mat, conversions, uoms);
    if (!(needBase > 0)) continue;
    const possible = Math.floor(stock / needBase);
    if (possible < minQty) {
      minQty = possible;
      limiting = { materialId: mat.id, name: mat.name };
    }
    if (possible <= 0) {
      return { qty: 0, limiting: { materialId: mat.id, name: mat.name } };
    }
  }
  if (!isFinite(minQty)) return { qty: 0 };
  return { qty: Math.max(0, Math.floor(minQty)), limiting };
}

export function decrementStock(
  lines: SaleLine[],
  allItems: Item[],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = []
): { id: string; newStock: number }[] {
  // Single source of truth: the same signed deltas the stock ledger posts.
  // This keeps the legacy "new balance" helper from drifting away from what
  // checkout actually writes (it clamps only because a display balance has no
  // negative state — the ledger keeps the true signed quantity).
  return stockDeltasForLines(lines, allItems, conversions, uoms).map(({ id, delta }) => {
    const item = allItems.find((i) => i.id === id);
    return { id, newStock: Math.max(0, (item?.stock ?? 0) + delta) };
  });
}

/**
 * Unclamped, signed quantities a sale removes from inventory, one entry per
 * affected item (BOM components included). This is the value that goes into
 * the stock_movements ledger; `decrementStock` keeps the legacy clamped
 * "new balance" shape for callers that still need it.
 */
export function stockDeltasForLines(
  lines: SaleLine[],
  allItems: Item[],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = []
): { id: string; delta: number }[] {
  const toBase = (qty: number, fromUOM: string | undefined, it: Item, fallback: string): number =>
    toBaseQty(qty, fromUOM || fallback, it, conversions, uoms);
  const deltas = new Map<string, number>();
  const take = (id: string, qty: number) => {
    if (!(qty > 0)) return;
    deltas.set(id, (deltas.get(id) ?? 0) - qty);
  };
  for (const line of lines) {
    const item = allItems.find((i) => i.id === line.itemId);
    if (!item) continue;
    const stampedFactor = Number(line.unitFactor);
    const baseQty =
      Number.isFinite(stampedFactor) && stampedFactor > 0
        ? line.qty * stampedFactor
        : toBase(line.qty, line.unit || item.saleUnit || undefined, item, item.baseUnit);
    if (item.bom && item.bom.length) {
        for (const b of item.bom) {
          const mat = allItems.find((i) => i.id === b.materialId);
          if (mat) take(mat.id, toBase(b.qty * baseQty, b.unit, mat, mat.baseUnit));
      }
      if (item.itemType === "intermediate") take(item.id, baseQty);
    } else {
      take(item.id, baseQty);
    }
  }
  return [...deltas.entries()].map(([id, delta]) => ({ id, delta }));
}

/**
 * Inverse of `decrementStock`: quantity to ADD back to `items.stock` when a
 * sale is voided. Mirrors the checkout rules exactly (line unit → base unit,
 * BOM exploded into its components, tracked intermediates included) so the
 * restoration cannot drift from the original deduction. Uses the sale line's
 * stamped `unitFactor` when present, so a later conversion-table edit cannot
 * change what a historical void restores.
 */
export function restoreStock(
  lines: SaleLine[],
  allItems: Item[],
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = [],
  uoms: UomInfo[] = []
): { id: string; newStock: number; qty: number }[] {
  const toBase = (qty: number, fromUOM: string | undefined, it: Item, fallback: string): number =>
    toBaseQty(qty, fromUOM || fallback, it, conversions, uoms);
  const updates = new Map<string, number>();
  const bump = (item: Item, qty: number) => {
    if (!(qty > 0)) return;
    const curr = updates.get(item.id) ?? item.stock;
    updates.set(item.id, curr + qty);
  };
  for (const line of lines) {
    const item = allItems.find((i) => i.id === line.itemId);
    if (!item) continue;
    const factor = Number(line.unitFactor);
    const baseQty =
      Number.isFinite(factor) && factor > 0
        ? line.qty * factor
        : toBase(line.qty, line.unit || item.saleUnit || undefined, item, item.baseUnit);
    if (item.bom && item.bom.length) {
      for (const b of item.bom) {
        const mat = allItems.find((i) => i.id === b.materialId);
          if (mat) bump(mat, toBase(b.qty * baseQty, b.unit, mat, mat.baseUnit));
      }
      if (item.itemType === "intermediate") bump(item, baseQty);
    } else {
      bump(item, baseQty);
    }
  }
  return [...updates.entries()].map(([id, newStock]) => {
    const item = allItems.find((i) => i.id === id);
    return { id, newStock, qty: item ? newStock - item.stock : 0 };
  });
}

import { convertPrice, convertQuantity, normUom, relatedUoms, type UomInfo } from "./uom";

/**
 * Convert a quantity from one unit to another using the shop's conversion table.
 * Delegates to the central engine (lib/uom) — now multi-level with automatic
 * reverse derivation. Falls back to 1:1 if no conversion is found.
 * @deprecated Prefer convertQuantity from "@/lib/uom" for new code.
 */
export function convertUnit(
  qty: number,
  fromUnit: string,
  toUnit: string,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[]
): number {
  return convertQuantity(qty, fromUnit, toUnit, conversions)?.value ?? qty;
}

/**
 * Given an item and a unit code, compute the factor to convert to its base unit.
 * Item-local `units[]` ratios participate as edges in the SAME central graph
 * (not a parallel system). Falls back to 1:1 when unconnected.
 * @deprecated Prefer convertQuantity from "@/lib/uom" for new code.
 */
export function unitFactor(
  item: Item,
  unitCode: string,
  conversions: Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[] = []
): number {
  const extra = (item.units || [])
    .filter((u) => Number.isFinite(u.ratio) && u.ratio > 0)
    .map((u) => ({ from: u.code, to: item.baseUnit, factor: u.ratio }));
  const r = convertQuantity(1, unitCode, item.baseUnit, conversions, extra);
  if (r) return r.value;
  // Legacy absolute fallback: direct local ratio match (pre-central behavior).
  const local = (item.units || []).find(
    (u) => normUom(u.code) === normUom(unitCode)
  );
  return local && Number.isFinite(local.ratio) ? local.ratio : 1;
}
