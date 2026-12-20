import { convertQuantity } from "@/lib/uom";
import type { UnitConversion } from "@/types";

type Conversions = Pick<UnitConversion, "fromUnit" | "toUnit" | "factor">[];
type Uoms = NonNullable<Parameters<typeof convertQuantity>[5]>;

export type StockInSaleUnit = {
  /** Whole selling units held. */
  whole: number;
  /** Label of the selling unit (or the base unit when it cannot convert). */
  unit: string;
  /** Leftover amount, in the base unit. 0 when it divides evenly. */
  remainder: number;
  /** Label of the base unit. */
  remainderUnit: string;
};

/**
 * Express an on-hand quantity in the item's SELLING unit.
 *
 * Stock is stored in the base unit (that is what the ledger moves), but the
 * shop counts in what it sells: 115 sheets with a 20-sheet pack is
 * "5 pack · 15 sheet". Never loses the fraction - the remainder is kept in
 * the base unit. With no conversion, or an unknown unit, it falls back to the
 * base unit rather than inventing a figure.
 */
export function stockInSaleUnit(opts: {
  stock: number;
  saleUom?: string | null;
  baseUom?: string | null;
  conversions: Conversions;
  uoms?: Uoms;
}): StockInSaleUnit {
  const stock = Number(opts.stock);
  const base = (opts.baseUom || "").trim();
  const sale = (opts.saleUom || base).trim();
  const asBase = {
    whole: Number.isFinite(stock) ? stock : 0,
    unit: base,
    remainder: 0,
    remainderUnit: base,
  };

  if (!Number.isFinite(stock) || stock < 0) return asBase;
  if (!sale || !base || sale.toLowerCase() === base.toLowerCase()) {
    return { ...asBase, unit: sale || base };
  }

  const conv = convertQuantity(1, sale, base, opts.conversions, [], opts.uoms ?? []);
  const factor = conv && conv.value > 0 ? conv.value : 0;
  // Factor 1 (sheets <-> pc style count units) must still display in the
  // sale unit - the old `> 1` guard fell back to the base label and the
  // list read "111 pc" for an item counted in sheets. Smaller sale
  // units (factor < 1, e.g. pages against sheet stock) keep the base
  // fallback so counts stay in the unit the ledger moves.
  if (!(factor >= 1)) return asBase;

  const whole = Math.floor(stock / factor + 1e-9);
  const remainder = Math.round((stock - whole * factor) * 1000) / 1000;
  if (whole === 0 && remainder > 0) {
    // Less than one selling unit: never print a misleading "0 pack".
    return {
      whole: remainder,
      unit: base,
      remainder: 0,
      remainderUnit: base,
    };
  }
  return {
    whole,
    unit: sale,
    remainder: remainder > 0 ? remainder : 0,
    remainderUnit: base,
  };
}
