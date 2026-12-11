import { describe, expect, it } from "vitest";
import { buildPurchaseHistoryRows, purchasePriceStats } from "./purchaseHistory";
import type { Item, PurchaseOrder } from "@/types";

const item = (partial: Partial<Item>): Item =>
  ({
    id: "paper",
    name: "Paper",
    category: "Materials",
    baseUnit: "sheet",
    purchaseUnit: "pack",
    stock: 0,
    cost: 0,
    price: 0,
    sku: "P",
    units: [],
    itemType: "material",
    isMaterial: true,
    ...partial,
  }) as Item;

const po = (partial: Partial<PurchaseOrder>): PurchaseOrder =>
  ({
    id: "po-1",
    number: "PO-1",
    vendor: "Paper Co",
    lines: [
      {
        materialId: "paper",
        name: "Paper",
        qty: 10,
        unit: "pack",
        unitCost: 15000,
      },
    ],
    subtotal: 150000,
    tax: 0,
    total: 150000,
    status: "received",
    createdBy: "u1",
    createdByName: "Buyer",
    createdAt: "2026-01-01T10:00:00Z",
    updatedAt: "2026-01-01T10:00:00Z",
    receivedAt: "2026-01-01T11:00:00Z",
    ...partial,
  }) as PurchaseOrder;

describe("purchase history read model", () => {
  it("keeps the original purchase price and normalizes to base UOM", () => {
    const rows = buildPurchaseHistoryRows(
      [po({ lines: [{ materialId: "paper", name: "Paper", qty: 10, unit: "pack", unitCost: 15000 }] })],
      [item({})],
      [{ fromUnit: "pack", toUnit: "sheet", factor: 20 } as never],
    );
    expect(rows[0]).toMatchObject({
      purchaseQty: 10,
      purchaseUom: "pack",
      baseQty: 200,
      baseUom: "sheet",
      unitPrice: 15000,
      normalizedUnitPrice: 750,
      totalCost: 150000,
      receivingStatus: "received",
    });
  });

  it("distinguishes partial receipts and calculates price change", () => {
    const rows = buildPurchaseHistoryRows(
      [
        po({ id: "old", number: "PO-OLD", createdAt: "2026-01-01T00:00:00Z" }),
        po({
          id: "new",
          number: "PO-NEW",
          createdAt: "2026-03-01T00:00:00Z",
          lines: [
            {
              materialId: "paper",
              name: "Paper",
              qty: 10,
              unit: "pack",
              unitCost: 18000,
              orderedBaseQty: 200,
              receivedBaseQty: 100,
            },
          ],
        }),
      ],
      [item({})],
      [{ fromUnit: "pack", toUnit: "sheet", factor: 20 } as never],
    );
    expect(rows.find((row) => row.reference === "PO-NEW")?.receivingStatus).toBe("partial");
    expect(rows.find((row) => row.reference === "PO-NEW")?.receivingUser).toBe("Not recorded");
    expect(purchasePriceStats(rows, "paper")).toMatchObject({
      latest: 900,
      previous: 750,
      change: 20,
    });
  });
});
