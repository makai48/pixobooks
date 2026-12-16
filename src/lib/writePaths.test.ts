import { describe, expect, it } from "vitest";
import { buildLocalSale, buildSaleWrite, stampCheckoutInput } from "@/lib/saleWrite";
import { isUniqueViolation } from "@/lib/syncEngine";
import { buildStockWrite } from "@/lib/stockWrite";
import { buildItemRow } from "@/hooks/useItems";
import { mapItem } from "@/lib/mappers";
import type { CheckoutInput } from "@/hooks/useSales";
import type { Settings, Item } from "@/types";

const settings = {
  taxRate: 18,
  loyalty: { enabled: true, pointsPerDollar: 1, dollarPerPoint: 0.02 },
  invoice: { prefix: "PB-", nextNumber: 1000, terms: "" },
} as unknown as Settings;

const baseItem = {
  id: "i1",
  sku: "SKU1",
  name: "Item",
  category: "General",
  price: 100,
  cost: 60,
  stock: 10,
  baseUnit: "pc",
  units: [],
  bom: null,
  isMaterial: false,
  itemType: "product",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
} as unknown as Item;

const input = {
  lines: [{ itemId: "i1", name: "A", qty: 2, unitPrice: 100, discountPct: 10 }],
  customerId: null,
  customerName: "Walk-in Customer",
  orderDiscountPct: 10,
  paymentMethod: "cash",
  cashierId: null,
  cashierName: "Cashier",
  items: [baseItem],
  settings,
  loyaltyRedeemPoints: 0,
} as unknown as CheckoutInput;

describe("buildSaleWrite", () => {
  it("computes number, totals, payment row and next invoice", () => {
    const b = buildSaleWrite(input);
    // Cash = receipt → R + prefix + 15-digit YYMMDDHHMMSSmmm timestamp.
    expect(b.number).toMatch(/^RPB-[A-Z]\d{6}[A-Z]\d{6}[A-Z]$/);
    expect(b.salePayload.total).toBeCloseTo(191.16, 1);
    expect(b.paymentRow).not.toBeNull();
    expect(b.nextInvoice.nextNumber).toBe(1001);
    expect(b.status).toBe("paid");
  });

  it("attributes a mobile-money payment to its channel", () => {
    const b = buildSaleWrite({
      ...input,
      paymentMethod: "mobile_money",
      paymentChannelId: "channel-mtn",
    });
    expect(b.paymentRow?.payment_method).toBe("mobile_money");
    expect(b.paymentRow?.payment_channel_id).toBe("channel-mtn");
  });

  it("omits the channel on non-mobile tenders", () => {
    const b = buildSaleWrite({ ...input, paymentMethod: "cash" });
    expect(b.paymentRow).not.toHaveProperty("payment_channel_id");
  });

  it("stamps created_at so the RPC never inserts a null timestamp", () => {
    const b = buildSaleWrite(input);
    const stamp = b.salePayload.created_at as string;
    expect(typeof stamp).toBe("string");
    expect(Number.isNaN(Date.parse(stamp))).toBe(false);
    expect(b.salePayload.updated_at).toBe(stamp);
    // Payments go through the same field-by-field populate, so they need the
    // same defaults and an id to survive the insert.
    expect(b.paymentRow?.created_at).toBe(stamp);
    expect(typeof b.paymentRow?.id).toBe("string");
  });

  it("keeps one timestamp through stamping, receipt building and replay", () => {
    const stamped = stampCheckoutInput(input);
    expect(stamped.createdAt).toBeTruthy();
    expect(buildSaleWrite(stamped).salePayload.created_at).toBe(
      stamped.createdAt
    );
    expect(buildLocalSale(stamped, "q9").createdAt).toBe(stamped.createdAt);
  });

  it("requires a customer for credit sales", () => {
    expect(() =>
      buildSaleWrite({ ...input, paymentMethod: "credit" })
    ).toThrow();
  });

  it("detects unique violations for number retry", () => {
    expect(isUniqueViolation({ code: "23505" })).toBe(true);
    expect(
      isUniqueViolation({ message: 'duplicate key value violates unique constraint "sales_number_key"' })
    ).toBe(true);
    expect(isUniqueViolation(new Error("Network failure"))).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });

  it("builds an instant local receipt with matching numbers", () => {
    const built = buildSaleWrite(input);
    const local = buildLocalSale(input, "q123");
    expect(local.id).toBe("offline-q123");
    // Timestamp numbers: each build stamps its own millisecond, so the two
    // builds agree on scheme (not the identical stamp).
    expect(built.salePayload.number).toMatch(/^RPB-[A-Z]\d{6}[A-Z]\d{6}[A-Z]$/);
    expect(local.number).toMatch(/^RPB-[A-Z]\d{6}[A-Z]\d{6}[A-Z]$/);
    expect(local.total).toBeCloseTo(built.salePayload.total as number, 5);
    expect(local.lines).toEqual(input.lines);
  });

  it("uses I + prefix for invoices (credit)", () => {
    const b = buildSaleWrite({
      ...input,
      paymentMethod: "credit",
      customerId: "6f1c2a94-7d3e-4a51-9c2b-8e4f0a1d5b77",
    });
    expect(b.number).toMatch(/^IPB-[A-Z]\d{6}[A-Z]\d{6}[A-Z]$/);
    expect(b.docType).toBe("invoice");
  });

  it("drops a legacy customer id instead of breaking the uuid column", () => {
    const b = buildSaleWrite({
      ...input,
      customerId: "cust-mtn",
      customerName: "MTN",
    });
    expect(b.salePayload.customer_id).toBeNull();
    // The receipt still carries the name the cashier selected.
    expect(b.salePayload.customer_name).toBe("MTN");
    expect(b.status).toBe("paid");
  });

  it("cannot record credit against a non-uuid customer", () => {
    expect(() =>
      buildSaleWrite({
        ...input,
        paymentMethod: "credit",
        customerId: "cust-mtn",
      })
    ).toThrow(/not linked to a valid account/i);
  });

  it("links a valid uuid customer and earns loyalty", () => {
    const id = "6f1c2a94-7d3e-4a51-9c2b-8e4f0a1d5b77";
    const b = buildSaleWrite({ ...input, customerId: id });
    expect(b.salePayload.customer_id).toBe(id);
    expect(b.loyaltyEarned).toBeGreaterThan(0);
  });

  it("caps loyalty redemption at the discounted basket value", () => {
    const b = buildSaleWrite({
      ...input,
      customerId: "6f1c2a94-7d3e-4a51-9c2b-8e4f0a1d5b77",
      loyaltyRedeemPoints: 100000,
    });
    expect(b.salePayload.loyalty_redeemed).toBe(8100);
    expect(b.salePayload.total).toBe(0);
  });

  it("stamps unitFactor from the LINE unit via item.units ratios (cart UOM change)", () => {
    // A pack is only defined by the item's own units[] ratio (20 sheets) —
    // no central conversion row and no category ratios. The cart repriced
    // the line per pack; the snapshot factor must still be pack->base (20),
    // or the server (which trusts unitFactor blindly) issues 1 pack = 1 sheet.
    const packItem = {
      ...baseItem,
      id: "i1",
      baseUnit: "sheet",
      saleUnit: "sheet",
      units: [
        { code: "sheet", label: "Sheet", ratio: 1 },
        { code: "pack", label: "Pack", ratio: 20 },
      ],
    } as unknown as Item;
    const b = buildSaleWrite({
      ...input,
      items: [packItem],
      lines: [{ itemId: "i1", name: "Paper", qty: 2, unit: "pack", unitPrice: 30000, discountPct: 0 }],
      conversions: [],
      uoms: [
        { code: "sheet", discrete: true },
        { code: "pack", discrete: true },
      ],
    } as unknown as CheckoutInput);
    const lines = b.salePayload.lines as { unit?: string; unitPrice: number; unitFactor: number }[];
    expect(lines[0].unit).toBe("pack");
    expect(lines[0].unitPrice).toBe(30000);
    expect(lines[0].unitFactor).toBe(20);
  });

  it("validates fractional qty against the LINE unit, not the item sale unit", () => {
    const kgItem = {
      ...baseItem,
      id: "i1",
      baseUnit: "pc",
      saleUnit: "pc",
      allowDecimalQty: false,
    } as unknown as Item;
    const uoms = [
      { code: "pc", discrete: true },
      { code: "kg", discrete: false },
    ];
    // 1.5 kg is sellable even though the item's sale unit (pc) is discrete.
    expect(() =>
      buildSaleWrite({
        ...input,
        items: [kgItem],
        lines: [{ itemId: "i1", name: "A", qty: 1.5, unit: "kg", unitPrice: 100, discountPct: 0 }],
        uoms,
        conversions: [],
      } as unknown as CheckoutInput)
    ).not.toThrow();
    // 1.5 pc is not, even though kg would allow it.
    expect(() =>
      buildSaleWrite({
        ...input,
        items: [kgItem],
        lines: [{ itemId: "i1", name: "A", qty: 1.5, unit: "pc", unitPrice: 100, discountPct: 0 }],
        uoms,
        conversions: [],
      } as unknown as CheckoutInput)
    ).toThrow(/whole number/i);
  });

  it("stamps the creation-time unitFactor so offline replay survives stripped UOM rows", () => {
    // Sheet/page only convert through same-category reference ratios.
    // Offline replay (syncEngine) re-attaches lean {code,discrete} UOM rows
    // with LIVE conversions — the factor must already be on the queued line.
    const printItem = {
      ...baseItem,
      id: "i1",
      baseUnit: "page",
      saleUnit: "page",
      units: [{ code: "page", label: "Page", ratio: 1 }],
    } as unknown as Item;
    const paperUoms = [
      { code: "page", discrete: true, categoryId: "paper", ratio: 0.5 },
      { code: "sheet", discrete: true, categoryId: "paper", ratio: 1 },
    ];
    const cart = {
      ...input,
      items: [printItem],
      lines: [{ itemId: "i1", name: "Print", qty: 3, unit: "sheet", unitPrice: 1000, discountPct: 0 }],
      conversions: [],
      uoms: paperUoms,
    } as unknown as CheckoutInput;
    const stamped = stampCheckoutInput(cart);
    expect(stamped.lines[0].unit).toBe("sheet");
    expect(stamped.lines[0].unitFactor).toBe(2);
    // Instant offline receipt carries the same stamped lines.
    expect(buildLocalSale(stamped, "q1").lines[0].unitFactor).toBe(2);
    // Replay with lean live UOM rows (no ratio/category) and no conversions:
    // the server totals still come from qty x unitPrice, and stock must
    // still issue 3 sheets x 2 = 6 pages via the stamped factor.
    const replayed = buildSaleWrite({
      ...stamped,
      conversions: [],
      uoms: [
        { code: "page", discrete: true },
        { code: "sheet", discrete: true },
      ],
    } as unknown as CheckoutInput);
    const lines = replayed.salePayload.lines as { unitFactor: number }[];
    expect(lines[0].unitFactor).toBe(2);
  });

  it("preserves a stamped number verbatim across builds (offline/replay)", () => {
    const stamped = stampCheckoutInput(input);
    expect(stamped.documentNumber).toMatch(/^RPB-[A-Z]\d{6}[A-Z]\d{6}[A-Z]$/);
    // Stamping is idempotent: re-stamping keeps the original number.
    expect(stampCheckoutInput(stamped).documentNumber).toBe(
      stamped.documentNumber
    );
    // Every later build — local receipt, server write, sync replay —
    // reuses the identical number.
    expect(buildSaleWrite(stamped).number).toBe(stamped.documentNumber);
    expect(buildSaleWrite(stamped).salePayload.number).toBe(
      stamped.documentNumber
    );
    expect(buildLocalSale(stamped, "q9").number).toBe(stamped.documentNumber);
  });
});

describe("buildStockWrite", () => {
  it("computes delta and row", () => {
    const b = buildStockWrite({
      itemId: "i1",
      itemName: "Item",
      oldStock: 10,
      newStock: 7,
    });
    expect(b.delta).toBe(-3);
    expect(b.row.new_stock).toBe(7);
    expect(b.row.old_stock).toBe(10);
  });

  it("keeps the business captured when the adjustment was queued", () => {
    const b = buildStockWrite({
      itemId: "i1",
      itemName: "Item",
      oldStock: 1,
      newStock: 2,
      businessId: "biz-queued",
    });
    expect(b.row.business_id).toBe("biz-queued");
  });

  it("clamps negative resulting stock to zero", () => {
    const b = buildStockWrite({
      itemId: "i1",
      itemName: "Item",
      oldStock: 3,
      newStock: -5,
    });
    expect(b.newStock).toBe(0);
    expect(b.delta).toBe(-3);
  });
});

describe("buildItemRow", () => {
  it("maps camelCase to snake_case with defaults", () => {
    const row = buildItemRow({ sku: "A", name: "A" });
    expect(row.sku).toBe("A");
    expect(row.base_unit).toBe("pc");
    expect(row.item_type).toBe("product");
  });

  it("only emits database column names", () => {
    const row = buildItemRow({
      sku: "A",
      name: "A",
      preferredSupplierId: "s1",
      lowStockThreshold: 3,
    });
    for (const key of Object.keys(row)) {
      expect(key).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it("keeps optional fields null and stamps a real updated_at", () => {
    const row = buildItemRow({ sku: "B", name: "Soap", priceUom: "pcs" });
    expect(row.barcode).toBeNull();
    expect(row.image_url).toBeNull();
    expect(row.price_uom).toBe("pcs");
    expect(Number.isNaN(Date.parse(String(row.updated_at)))).toBe(false);
  });

  it("derives material flags from the item type", () => {
    const row = buildItemRow({ sku: "M", name: "Ink", itemType: "material" });
    expect(row.is_material).toBe(true);
    expect(row.item_type).toBe("material");
  });

  it("sends is_active only when the caller carries the flag", () => {
    // A partial payload that never read the item must not reactivate it;
    // new items take the column default instead.
    expect("is_active" in buildItemRow({ sku: "A", name: "A" })).toBe(false);
    expect(
      buildItemRow({ sku: "A", name: "A", active: false }).is_active
    ).toBe(false);
    expect(
      buildItemRow({ sku: "A", name: "A", active: true }).is_active
    ).toBe(true);
  });
});

describe("mapItem active flag", () => {
  const baseRow = { id: "i1", sku: "S1", name: "Soap", category: "General" };

  it("reads false only from an explicit false column", () => {
    expect(mapItem({ ...baseRow, is_active: false }).active).toBe(false);
    expect(mapItem({ ...baseRow, is_active: true }).active).toBe(true);
  });

  it("defaults active when the column is absent (pre-migration database)", () => {
    expect(mapItem(baseRow).active).toBe(true);
    expect(mapItem({ ...baseRow, is_active: null }).active).toBe(true);
  });
});
