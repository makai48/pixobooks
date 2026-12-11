import { describe, expect, it } from "vitest";
import { availableStockWithSharing } from "./stockSharing";
import type { Item, StockSharingMapping } from "@/types";

const item = (id: string, stock: number, baseUnit: string): Item =>
  ({
    id,
    name: id,
    stock,
    baseUnit,
    units: [],
    itemType: "material",
    isMaterial: true,
  }) as unknown as Item;

const mapping = (
  direction: StockSharingMapping["direction"] = "source_to_destination",
): StockSharingMapping => ({
  id: "m1",
  businessId: "b1",
  sourceItemId: "pack",
  destinationItemId: "sheet",
  ratio: 20,
  direction,
  active: true,
  createdAt: "",
  updatedAt: "",
});

describe("stock-sharing availability read model", () => {
  it("adds explicitly mapped source stock to the destination view", () => {
    expect(
      availableStockWithSharing(
        "sheet",
        [item("sheet", 0, "sheet"), item("pack", 5, "pack")],
        [mapping()],
      ),
    ).toBe(100);
  });

  it("does not use inactive or unrelated items", () => {
    const inactive = { ...mapping(), active: false };
    expect(
      availableStockWithSharing(
        "sheet",
        [item("sheet", 3, "sheet"), item("pack", 5, "pack"), item("other", 99, "pc")],
        [inactive],
      ),
    ).toBe(3);
  });

  it("supports an explicitly bidirectional mapping without recursion", () => {
    expect(
      availableStockWithSharing(
        "pack",
        [item("pack", 0, "pack"), item("sheet", 40, "sheet")],
        [{ ...mapping("bidirectional") }],
      ),
    ).toBe(2);
  });
});
