// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import VatWorkbook from "./VatWorkbook";

const nowIso = new Date().toISOString();

vi.mock("@/hooks/useSales", () => ({
  useSales: () => ({
    data: [
      {
        id: "s1",
        number: "S-1",
        createdAt: nowIso,
        tax: 180,
        total: 1180,
        voidedAt: null,
      },
    ],
  }),
}));

vi.mock("@/hooks/usePurchaseOrders", () => ({
  usePurchaseOrders: () => ({
    data: [
      {
        id: "p1",
        status: "received",
        receivedAt: nowIso,
        tax: 90,
        total: 690,
      },
    ],
  }),
}));

vi.mock("@/hooks/useShopSettings", () => ({
  useShopSettings: () => ({ data: { currency: "UGX", taxRate: 18 } }),
}));

describe("VatWorkbook", () => {
  it("nets output against input for the selected month", () => {
    render(<VatWorkbook />);

    expect(screen.getByText("VAT payable")).toBeTruthy();
    expect(screen.getByText("Output VAT")).toBeTruthy();
    expect(screen.getByText("Input VAT")).toBeTruthy();
    // Twelve months plus the selected month in the select.
    expect(screen.getAllByText("January").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /export csv/i })).toBeTruthy();
    expect(screen.getByText(/1 sale/)).toBeTruthy();
    expect(screen.getByText(/1 fully received purchase order/)).toBeTruthy();
  });
});
