import { describe, expect, it } from "vitest";
import { stockInSaleUnit } from "@/lib/stockDisplay";

const conversions = [{ fromUnit: "pack", toUnit: "sheet", factor: 20 }];
const opts = (over: Record<string, unknown> = {}) => ({
  stock: 0,
  saleUom: "pack",
  baseUom: "sheet",
  conversions,
  ...over,
});

describe("stockInSaleUnit", () => {
  it("splits into whole packs and leftover sheets", () => {
    // 6 packs (120 sheets) minus 5 sold = 115 sheets.
    expect(stockInSaleUnit(opts({ stock: 115 }))).toEqual({
      whole: 5,
      unit: "pack",
      remainder: 15,
      remainderUnit: "sheet",
    });
  });

  it("has no remainder when it divides evenly", () => {
    expect(stockInSaleUnit(opts({ stock: 120 }))).toEqual({
      whole: 6,
      unit: "pack",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("shows plain sheets when the sale unit is the base unit", () => {
    expect(stockInSaleUnit(opts({ stock: 115, saleUom: "sheet" }))).toEqual({
      whole: 115,
      unit: "sheet",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("falls back to the base unit when there is no conversion", () => {
    expect(stockInSaleUnit(opts({ stock: 115, conversions: [] }))).toEqual({
      whole: 115,
      unit: "sheet",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("keeps a fractional remainder", () => {
    // Half a pack is shown in the base unit, not as "0 pack".
    expect(stockInSaleUnit(opts({ stock: 0.5 }))).toEqual({
      whole: 0.5,
      unit: "sheet",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("shows less than one selling unit plainly", () => {
    expect(stockInSaleUnit(opts({ stock: 6 }))).toEqual({
      whole: 6,
      unit: "sheet",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("keeps the selling unit for an empty stock", () => {
    expect(stockInSaleUnit(opts({ stock: 0 }))).toEqual({
      whole: 0,
      unit: "pack",
      remainder: 0,
      remainderUnit: "sheet",
    });
  });

  it("handles a negative or invalid quantity in the base unit", () => {
    expect(stockInSaleUnit(opts({ stock: -3 }))).toEqual({
      whole: -3,
      unit: "sheet",
      remainder: 0,
      remainderUnit: "sheet",
    });
    expect(stockInSaleUnit(opts({ stock: Number.NaN })).whole).toBe(0);
  });

  it("shows the sale unit at factor 1 under a different code (sheets vs pc)", () => {
    // ArtBoard regression: base pc, sale sheets, 1 sheet = 1 pc.
    expect(
      stockInSaleUnit({ stock: 111, saleUom: "sheets", baseUom: "pc", conversions: [{ fromUnit: "sheets", toUnit: "pc", factor: 1 }] }),
    ).toEqual({ whole: 111, unit: "sheets", remainder: 0, remainderUnit: "pc" });
  });

  it("keeps the base fallback when the sale unit is smaller (factor < 1)", () => {
    expect(
      stockInSaleUnit({ stock: 736.5, saleUom: "page", baseUom: "sheet", conversions: [{ fromUnit: "page", toUnit: "sheet", factor: 0.5 }] }),
    ).toEqual({ whole: 736.5, unit: "sheet", remainder: 0, remainderUnit: "sheet" });
  });

  it("does not lose a pack to floating point", () => {
    expect(stockInSaleUnit(opts({ stock: 119.999999 })).whole).toBe(5);
  });
});
