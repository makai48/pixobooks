import { describe, expect, it } from "vitest";
import { recognisedSaleCost } from "@/lib/itemPricing";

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
});
