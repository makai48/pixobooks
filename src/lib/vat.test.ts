import { describe, expect, it } from "vitest";
import { monthBounds, monthlyVatRows, vatSummary } from "./vat";
import type { PurchaseOrder, Sale } from "@/types";

const sale = (partial: Partial<Sale>): Sale =>
  ({ id: "s", number: "S-1", createdAt: "2026-01-15T12:00:00", tax: 0, total: 0, ...partial }) as Sale;

const po = (partial: Partial<PurchaseOrder>): PurchaseOrder =>
  ({
    id: "p",
    number: "PO-1",
    status: "received",
    receivedAt: "2026-01-20T12:00:00",
    tax: 0,
    total: 0,
    ...partial,
  }) as PurchaseOrder;

const january = { from: "2026-01-01", to: "2026-01-31" };

describe("vatSummary", () => {
  it("sums output VAT and the taxable base from non-voided sales", () => {
    const s = vatSummary(
      [
        sale({ tax: 180, total: 1180 }),
        sale({ tax: 20, total: 120 }),
        sale({ tax: 999, total: 9999, voidedAt: "2026-01-16T00:00:00" }),
        sale({ tax: 50, total: 300, createdAt: "2026-02-02T12:00:00" }),
      ],
      [],
      january.from,
      january.to,
    );
    expect(s.outputVat).toBe(200);
    expect(s.taxableSales).toBe(1100);
    expect(s.salesCount).toBe(2);
    expect(s.inputVat).toBe(0);
    expect(s.net).toBe(200);
  });

  it("claims input VAT only from fully received POs in the period", () => {
    const s = vatSummary(
      [sale({ tax: 180, total: 1180 })],
      [
        po({ tax: 90, total: 690 }),
        po({ id: "draft", status: "ordered", tax: 500, total: 5000 }),
        po({ id: "old", receivedAt: "2025-12-31T12:00:00", tax: 70, total: 570 }),
        po({ id: "none", receivedAt: null, tax: 60, total: 560 }),
      ],
      january.from,
      january.to,
    );
    expect(s.inputVat).toBe(90);
    expect(s.taxablePurchases).toBe(600);
    expect(s.purchasesCount).toBe(1);
    expect(s.net).toBe(90);
  });

  it("reports a credit as a negative net", () => {
    const s = vatSummary([], [po({ tax: 75, total: 575 })], january.from, january.to);
    expect(s.outputVat).toBe(0);
    expect(s.inputVat).toBe(75);
    expect(s.net).toBe(-75);
  });

  it("rounds to cents instead of leaking float noise", () => {
    const s = vatSummary(
      [sale({ tax: 0.1, total: 1.1 }), sale({ tax: 0.2, total: 1.2 })],
      [],
      january.from,
      january.to,
    );
    expect(s.outputVat).toBe(0.3);
  });
});

describe("monthBounds", () => {
  it("spans the whole month including leap days", () => {
    expect(monthBounds(2028, 1)).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(monthBounds(2026, 11)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });
});

describe("monthlyVatRows", () => {
  it("returns twelve rows with each document in its own month", () => {
    const rows = monthlyVatRows(
      [
        sale({ tax: 10, total: 110, createdAt: "2026-01-10T12:00:00" }),
        sale({ tax: 20, total: 220, createdAt: "2026-12-10T12:00:00" }),
      ],
      [po({ tax: 5, total: 55, receivedAt: "2026-06-10T12:00:00" })],
      2026,
    );
    expect(rows).toHaveLength(12);
    expect(rows[0]).toMatchObject({ month: 0, outputVat: 10, inputVat: 0, net: 10 });
    expect(rows[5].inputVat).toBe(5);
    expect(rows[11]).toMatchObject({ outputVat: 20, net: 20 });
    expect(rows.reduce((sum, r) => sum + r.net, 0)).toBe(25);
  });
});
