import { describe, expect, it } from "vitest";
import { reorderVendor, suggestReorders } from "./reorder";
import type { Item } from "@/types";

const item = (partial: Partial<Item>): Item =>
  ({
    id: "i",
    name: "Item",
    stock: 0,
    lowStockThreshold: 10,
    itemType: "ready",
    productCategory: "goods",
    baseUnit: "pc",
    purchaseUnit: "box",
    cost: 5,
    ...partial,
  }) as Item;

describe("suggestReorders", () => {
  it("suggests nothing for healthy stock", () => {
    expect(suggestReorders([item({ stock: 50 })])).toEqual([]);
  });

  it("tops a short item up to twice its threshold and groups by supplier", () => {
    const groups = suggestReorders([
      item({ id: "a", name: "Sugar", stock: 2, lowStockThreshold: 10, preferredSupplierId: "sup1", preferredSupplierName: "Acme" }),
      item({ id: "b", name: "Salt", stock: 8, lowStockThreshold: 10, preferredSupplierId: "sup1", preferredSupplierName: "Acme" }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].supplierName).toBe("Acme");
    expect(groups[0].lines).toHaveLength(2);
    expect(groups[0].lines[0]).toMatchObject({ materialId: "a", qty: 18, unit: "box", unitCost: 5 });
    expect(groups[0].lines[1].qty).toBe(12);
    // Heaviest shortfall first.
    expect(groups[0].suggestions[0].item.id).toBe("a");
  });

  it("keeps decimal units and floors at one unit", () => {
    const [group] = suggestReorders([
      item({ stock: 0.2, lowStockThreshold: 0.5, allowDecimalQty: true }),
      item({ id: "big", stock: 0.2, lowStockThreshold: 5, allowDecimalQty: true }),
    ]);
    expect(group.lines[0].qty).toBe(1);
    expect(group.lines[1].qty).toBe(9.8);
  });

  it("skips services, non-purchasable items and items without a threshold", () => {
    const groups = suggestReorders([
      item({ id: "svc", productCategory: "service" }),
      item({ id: "no-buy", canPurchase: false }),
      item({ id: "no-threshold", lowStockThreshold: 0, stock: 0 }),
    ]);
    expect(groups).toEqual([]);
  });

  it("puts unsupplied items last and prefills no vendor for them", () => {
    const groups = suggestReorders([
      item({ id: "x", name: "Loose", stock: 0 }),
      item({ id: "y", name: "Boxed", stock: 0, preferredSupplierId: "s", preferredSupplierName: "Zeta" }),
    ]);
    expect(groups.map((g) => g.supplierName)).toEqual(["Zeta", "No preferred supplier"]);
    expect(reorderVendor(groups[0])).toBe("Zeta");
    expect(reorderVendor(groups[1])).toBe("");
  });
});
