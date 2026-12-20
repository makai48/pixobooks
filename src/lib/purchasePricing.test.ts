import { describe, expect, it } from "vitest";
import { purchaseUnitCost } from "./purchasePricing";

describe("purchaseUnitCost", () => {
  it("converts the catalog cost into the selected PO UOM", () => {
    expect(
      purchaseUnitCost(
        { cost: 12000, costUom: "box", baseUnit: "piece" },
        "piece",
        [{ fromUnit: "box", toUnit: "piece", factor: 12 }],
      ),
    ).toBe(1000);
  });

  it("keeps the preset cost when no conversion is configured", () => {
    expect(
      purchaseUnitCost(
        { cost: 500, costUom: "ream", baseUnit: "ream" },
        "sheet",
        [],
      ),
    ).toBe(500);
  });
});
