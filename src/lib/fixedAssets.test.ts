import { describe, expect, it } from "vitest";
import { newAssetNumber, valuationForAsset } from "@/lib/fixedAssets";

const base = {
  purchaseCost: 1_200_000,
  salvageValue: 120_000,
  usefulLifeMonths: 60,
  inServiceDate: "2026-01-01",
  retiredDate: null,
};

describe("fixed asset valuation", () => {
  it("calculates straight-line depreciation and current value", () => {
    const result = valuationForAsset(base, "2026-07-01");
    expect(result.monthlyDepreciation).toBe(18_000);
    expect(result.annualDepreciation).toBe(216_000);
    expect(result.depreciationRate).toBeCloseTo(18, 8);
    expect(result.accumulatedDepreciation).toBeGreaterThan(107_000);
    expect(result.currentValue).toBeLessThan(1_100_000);
    expect(result.currentValue).toBeGreaterThan(1_000_000);
    expect(result.status).toBe("active");
  });

  it("never depreciates before service or below salvage value", () => {
    expect(valuationForAsset(base, "2025-12-01").currentValue).toBe(1_200_000);
    const end = valuationForAsset(base, "2032-01-01");
    expect(end.currentValue).toBe(120_000);
    expect(end.status).toBe("fully_depreciated");
  });

  it("caps depreciation at retirement", () => {
    const result = valuationForAsset(
      { ...base, retiredDate: "2026-03-01" },
      "2027-01-01",
    );
    expect(result.status).toBe("retired");
    expect(result.elapsedDays).toBe(59);
  });
});

describe("asset numbers", () => {
  it("returns the first available number", () => {
    expect(
      newAssetNumber([
        { assetNumber: "FA-2026-001" } as never,
        { assetNumber: "FA-2026-003" } as never,
      ]),
    ).toBe("FA-2026-002");
  });
});
