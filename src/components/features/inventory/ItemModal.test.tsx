// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, screen, cleanup } from "@testing-library/react";
import ItemModal from "./ItemModal";

const mocks = vi.hoisted(() => ({
  refetchSuppliers: vi.fn(),
  suppliers: [{ id: "sup1", name: "Acme Ltd", phone: null, email: null }],
  uoms: [] as { code: string; name: string; isActive: boolean; discrete: boolean }[],
  conversions: [] as { fromUnit: string; toUnit: string; factor: number }[],
}));

vi.mock("@/hooks/useItems", () => ({
  useItems: () => ({ data: [] }),
  useUpsertItem: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useShopSettings", () => ({
  useShopSettings: () => ({ data: { currency: "UGX", categories: ["General"] } }),
}));
vi.mock("@/hooks/useUnitConversions", () => ({
  useUnitConversions: () => ({ data: mocks.conversions }),
}));
vi.mock("@/hooks/useUoms", () => ({ useUoms: () => ({ data: mocks.uoms }) }));
vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    profile: { id: "u1", name: "Tester" },
    canViewCosts: true,
    can: () => true,
  }),
}));
vi.mock("@/hooks/useSuppliers", () => ({
  useSuppliers: () => ({
    data: mocks.suppliers,
    refetch: mocks.refetchSuppliers,
  }),
  useUpsertSupplier: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

afterEach(() => {
  cleanup();
  mocks.uoms = [];
  mocks.conversions = [];
});

describe("ItemModal channels and supplier", () => {
  it("hides Sale Price as soon as Point of Sale is unchecked", () => {
    render(<ItemModal item={null} onClose={() => undefined} />);

    expect(screen.getByLabelText(/sale price/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/point of sale/i));
    expect(screen.queryByLabelText(/sale price/i)).toBeNull();
  });

  it("lists the full supplier register and opens the add-supplier sheet", () => {
    render(<ItemModal item={null} onClose={() => undefined} />);

    const supplierInput = screen.getByLabelText(/preferred supplier/i);
    fireEvent.focus(supplierInput);
    expect(screen.getByRole("option", { name: "Acme Ltd" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /new$/i }));
    expect(screen.getByText("Add a supplier")).toBeTruthy();
    expect(mocks.refetchSuppliers).toHaveBeenCalled();
  });

  it("offers the complete UOM register in Purchase UOM", () => {
    mocks.uoms = [
      { code: "box", name: "Box", isActive: true, discrete: true },
      { code: "piece", name: "Piece", isActive: true, discrete: true },
      // Deactivated units are still part of the complete register.
      { code: "ream", name: "Ream", isActive: false, discrete: true },
      { code: "sheet", name: "Sheet", isActive: true, discrete: true },
    ];
    render(<ItemModal item={null} onClose={() => undefined} />);

    fireEvent.focus(screen.getByLabelText(/purchase uom/i));
    for (const code of ["box", "piece", "ream", "sheet"]) {
      expect(screen.getByRole("option", { name: code })).toBeTruthy();
    }
  });

  it("shares one unit between stock and the low-stock threshold", () => {
    mocks.uoms = [
      { code: "pc", name: "Piece", isActive: true, discrete: true },
      { code: "pack", name: "Pack", isActive: true, discrete: true },
    ];
    mocks.conversions = [{ fromUnit: "pack", toUnit: "pc", factor: 20 }];
    render(<ItemModal item={null} onClose={() => undefined} />);

    const stockUom = screen.getByLabelText(/stock on hand unit/i) as HTMLInputElement;
    expect(stockUom.value).toBe("pc");
    // The threshold has no selector of its own - it is locked to the stock unit.
    expect(screen.queryByLabelText(/low-stock threshold unit/i)).toBeNull();
    expect(
      screen.getByTitle(/locked to the stock unit/i).textContent?.trim()
    ).toBe("pc");
  });

  it("re-expresses stock and threshold together when the unit changes", () => {
    mocks.uoms = [
      { code: "pc", name: "Piece", isActive: true, discrete: true },
      { code: "pack", name: "Pack", isActive: true, discrete: true },
    ];
    mocks.conversions = [{ fromUnit: "pack", toUnit: "pc", factor: 20 }];
    render(<ItemModal item={null} onClose={() => undefined} />);

    fireEvent.change(screen.getByLabelText(/initial stock on hand/i), {
      target: { value: "40" },
    });
    fireEvent.change(screen.getByLabelText(/low-stock alert threshold/i), {
      target: { value: "100" },
    });

    const unit = screen.getByLabelText(/stock on hand unit/i);
    fireEvent.focus(unit);
    fireEvent.change(unit, { target: { value: "pack" } });
    fireEvent.mouseDown(screen.getByRole("option", { name: "pack" }));

    // 40 pieces = 2 packs, 100 pieces = 5 packs - both keep their meaning.
    expect(
      (screen.getByLabelText(/initial stock on hand/i) as HTMLInputElement).value
    ).toBe("2");
    expect(
      (screen.getByLabelText(/low-stock alert threshold/i) as HTMLInputElement).value
    ).toBe("5");
  });
});
