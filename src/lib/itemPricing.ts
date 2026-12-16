import { convertPrice, type UomEdge } from "@/lib/uom";
import type { UnitConversion } from "@/types";

type Conversions = Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[];
type Uoms = NonNullable<Parameters<typeof convertPrice>[4]>;

/**
 * Direct cost recognition: the cost of one SALE unit, derived from what the
 * shop paid per PURCHASE unit.
 *
 * The conversion is inverted for money by `convertPrice` (12,000 / box with
 * 12 pieces per box is 1,000 / piece). Returns null when the two units have no
 * conversion path, so the caller can leave a manually entered cost alone.
 * Rounded to cents.
 */
export function recognisedSaleCost(
  purchaseUnit: string,
  saleUnit: string,
  purchasePrice: number,
  conversions: Conversions,
  uoms: Uoms = []
): number | null {
  if (!purchaseUnit || !saleUnit) return null;
  if (!Number.isFinite(purchasePrice) || purchasePrice < 0) return null;
  const conv = convertPrice(
    purchasePrice,
    purchaseUnit,
    saleUnit,
    conversions,
    uoms
  );
  if (!conv.ok) return null;
  return Math.round(conv.value * 100) / 100;
}

/**
 * The item's cost expressed in its SELLING unit.
 *
 * Items store `cost` in `costUom` (the base unit, written on save) while
 * `price` is per `priceUom`/sale unit. Comparing the two raw numbers is
 * meaningless when they differ - a pack of 20 with a 750/piece cost and an
 * 18 000/pack price is a 16.7 % margin, not 96 %. Falls back to the stored
 * cost when the units cannot be converted, so it is never worse than before.
 */
export function saleUnitCost(opts: {
  cost: number;
  costUom?: string | null;
  saleUom?: string | null;
  fallbackUom?: string | null;
  conversions: Conversions;
  uoms?: Uoms;
  extraEdges?: UomEdge[];
}): number {
  const from = opts.costUom || opts.fallbackUom || "";
  const to = opts.saleUom || opts.fallbackUom || "";
  if (!from || !to || from.toLowerCase() === to.toLowerCase()) return opts.cost;
  const conv = convertPrice(
    opts.cost,
    from,
    to,
    opts.conversions,
    opts.uoms ?? [],
    opts.extraEdges ?? []
  );
  return conv.ok ? conv.value : opts.cost;
}

/** Gross margin as a percentage of the selling price. 0 when there is no price. */
export function marginPercent(price: number, cost: number): number {
  if (!(price > 0)) return 0;
  return ((price - cost) / price) * 100;
}
