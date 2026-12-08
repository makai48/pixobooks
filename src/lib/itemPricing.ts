import { convertPrice } from "@/lib/uom";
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
