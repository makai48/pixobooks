import { describe, expect, it } from "vitest";
import {
  marginPercent,
  recognisedSaleCost,
  saleUnitCost,
} from "@/lib/itemPricing";

const conversions = [
  { fromUnit: "box", toUnit: "piece", factor: 12 },
  { fromUnit: "carton", toUnit: "box", factor: 10 },
];

describe("recognisedSaleCost", () => {
  it("converts a purchase price to a sale-unit cost", () => {
    expect(recognisedSaleCost("box", "piece", 1200, conversions)).toBe(100);
  });

  it("follows a chain", () => {
    // 1 carton = 10 boxes = 120 pieces; 12,000 / carton -> 100 / piece.
    expect(recognisedSaleCost("carton", "piece", 12000, conversions)).toBe(100);
  });

  it("keeps the price for the same unit", () => {
    expect(recognisedSaleCost("piece", "piece", 350, conversions)).toBe(350);
  });

  it("returns null when there is no conversion path", () => {
    expect(recognisedSaleCost("box", "kg", 1200, conversions)).toBeNull();
    expect(recognisedSaleCost("box", "piece", 1200, [])).toBeNull();
  });

  it("returns null for an empty unit or an invalid price", () => {
    expect(recognisedSaleCost("", "piece", 1200, conversions)).toBeNull();
    expect(recognisedSaleCost("box", "", 1200, conversions)).toBeNull();
    expect(recognisedSaleCost("box", "piece", -1, conversions)).toBeNull();
    expect(recognisedSaleCost("box", "piece", Number.NaN, conversions)).toBeNull();
  });

  it("accepts a zero price", () => {
    expect(recognisedSaleCost("box", "piece", 0, conversions)).toBe(0);
  });

  it("rounds to cents", () => {
    const three = [{ fromUnit: "pack", toUnit: "piece", factor: 3 }];
    expect(recognisedSaleCost("pack", "piece", 1000, three)).toBe(333.33);
  });

  it("matches the shop example: pack of 20 at 11 000, sold at 1 500 a sheet", () => {
    const packOf20 = [{ fromUnit: "pack", toUnit: "sheet", factor: 20 }];
    const cost = recognisedSaleCost("pack", "sheet", 11000, packOf20);
    expect(cost).toBe(550);
    expect(marginPercent(1500, cost as number)).toBeCloseTo(63.33, 2);
  });

  it("recognises a cost across families when a conversion exists", () => {
    const pair = [{ fromUnit: "kg", toUnit: "litre", factor: 2 }];
    const uoms = [
      { code: "kg", categoryId: "weight", discrete: false },
      { code: "litre", categoryId: "volume", discrete: false },
    ] as unknown as NonNullable<Parameters<typeof recognisedSaleCost>[4]>;
    expect(recognisedSaleCost("kg", "litre", 1000, pair, uoms)).toBe(500);
  });
});

describe("saleUnitCost", () => {
  // One pack holds 20 pieces.
  const conversions = [{ fromUnit: "pack", toUnit: "piece", factor: 20 }];

  it("reads a base-unit cost in the selling unit", () => {
    // 750 per piece is 15 000 per pack - the cost the pack price must be
    // compared against.
    expect(
      saleUnitCost({ cost: 750, costUom: "piece", saleUom: "pack", conversions })
    ).toBeCloseTo(15000, 6);
  });

  it("leaves the cost alone when the units already agree", () => {
    expect(
      saleUnitCost({ cost: 15000, costUom: "pack", saleUom: "pack", conversions })
    ).toBe(15000);
  });

  it("falls back to the stored cost when no conversion exists", () => {
    expect(
      saleUnitCost({ cost: 750, costUom: "piece", saleUom: "pack", conversions: [] })
    ).toBe(750);
  });

  it("uses the base unit when the cost unit is unknown", () => {
    expect(
      saleUnitCost({ cost: 750, fallbackUom: "piece", saleUom: "pack", conversions })
    ).toBeCloseTo(15000, 6);
  });

  it("returns the cost when there are no units at all", () => {
    expect(saleUnitCost({ cost: 750, conversions })).toBe(750);
  });
});

describe("marginPercent", () => {
  it("is the share of the price that is profit", () => {
    expect(marginPercent(18000, 15000)).toBeCloseTo(16.667, 2);
  });

  it("is zero without a price", () => {
    expect(marginPercent(0, 100)).toBe(0);
    expect(marginPercent(-5, 100)).toBe(0);
  });

  it("is negative when selling below cost", () => {
    expect(marginPercent(100, 120)).toBeCloseTo(-20, 6);
  });
});
