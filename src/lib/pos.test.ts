import { describe, expect, it } from "vitest";
import { cartLineUnitOptions, computeTotals, computeItemCost, computeCartCost, priceForCartUnit, producibleFromBOM, decrementStock, restoreStock } from "@/lib/pos";
import type { Item, SaleLine } from "@/types";

const item = (over: Partial<Item>): Item => ({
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
  ...over,
});

describe("computeTotals", () => {
  it("sums subtotal, discounts, tax", () => {
    const lines: SaleLine[] = [
      { itemId: "i1", name: "A", qty: 2, unitPrice: 100, discountPct: 10 } as SaleLine,
      { itemId: "i2", name: "B", qty: 1, unitPrice: 50, discountPct: 0 } as SaleLine,
    ];
    const t = computeTotals(lines, 10, { taxRate: 18 });
    // subtotal 250, line discount 20, afterLine 230, order 23, after 207, tax 37.26
    expect(t.subtotal).toBe(250);
    expect(t.lineDiscountTotal).toBe(20);
    expect(t.orderDiscountValue).toBeCloseTo(23, 5);
    expect(t.tax).toBeCloseTo(37.26, 2);
    expect(t.total).toBeCloseTo(244.26, 2);
  });

  it("never goes negative with over-discount", () => {
    const lines: SaleLine[] = [{ itemId: "i1", name: "A", qty: 1, unitPrice: 10, discountPct: 0 } as SaleLine];
    const t = computeTotals(lines, 200, { taxRate: 18 }, 100);
    expect(t.total).toBeGreaterThanOrEqual(0);
  });
});

describe("computeItemCost", () => {
  it("uses BOM when present", () => {
    const mat = item({ id: "m1", cost: 5, stock: 100 });
    const prod = item({ id: "p1", cost: 999, bom: [{ materialId: "m1", qty: 3 }] });
    expect(computeItemCost(prod, [mat, prod])).toBe(15);
  });

  it("converts BOM quantities stated in non-base units", () => {
    const paper = item({
      id: "paper",
      cost: 0.04,
      baseUnit: "sheet",
      units: [
        { code: "sheet", label: "Sheet", ratio: 1 },
        { code: "ream", label: "Ream (500)", ratio: 500 },
      ],
    });
    const byPage = item({
      id: "byPage",
      bom: [{ materialId: "paper", qty: 1, unit: "page" }],
    });
    const byReam = item({
      id: "byReam",
      bom: [{ materialId: "paper", qty: 1, unit: "ream" }],
    });
    const uoms = [
      { code: "sheet", discrete: true, categoryId: "paper", ratio: 1 },
      { code: "page", discrete: true, categoryId: "paper", ratio: 0.5 },
    ];
    // 1 page = 0.5 sheet x 0.04 = 0.02 (the old raw-qty math said 0.04).
    expect(computeItemCost(byPage, [paper, byPage], [], uoms)).toBeCloseTo(0.02, 9);
    // 1 ream = 500 sheets x 0.04 = 20 (the old math said 0.04).
    expect(computeItemCost(byReam, [paper, byReam])).toBe(20);
  });
});

describe("computeCartCost", () => {
  // One pack holds 20 sheets; the item costs 550 per sheet.
  const conversions = [{ fromUnit: "pack", toUnit: "sheet", factor: 20 }];
  const paper = item({
    id: "p1",
    name: "A4 Paper",
    cost: 550,
    baseUnit: "sheet",
    saleUnit: "sheet",
    costUom: "sheet",
    priceUom: "sheet",
  });
  const line = (unit: string, qty: number): SaleLine =>
    ({ itemId: "p1", name: "A4 Paper", qty, unit, unitPrice: 1500, discountPct: 0 }) as SaleLine;

  it("reads the cost in the unit each line sells in", () => {
    expect(computeCartCost([line("sheet", 2)], [paper], conversions)).toBe(1100);
    // One pack is 20 sheets, so it costs 20 x 550.
    expect(computeCartCost([line("pack", 1)], [paper], conversions)).toBe(11000);
  });

  it("falls back to the stored cost when the units cannot convert", () => {
    expect(computeCartCost([line("kg", 2)], [paper], conversions)).toBe(1100);
  });
});

describe("cart line UOM options and pricing", () => {
  const uoms = [
    { code: "sheet", discrete: true, categoryId: "paper", ratio: 1 },
    { code: "page", discrete: true, categoryId: "paper", ratio: 0.5 },
    { code: "ream", discrete: true, categoryId: "paper", ratio: 500 },
    { code: "pc", discrete: true, categoryId: "general", ratio: 1 },
  ];
  const print = item({
    id: "print",
    price: 500,
    priceUom: "page",
    baseUnit: "page",
    saleUnit: "page",
    units: [{ code: "page", label: "Page", ratio: 1 }],
  });

  it("lists only conversion-related UOMs, sale unit first", () => {
    const options = cartLineUnitOptions(print, [], uoms);
    expect(options.map((o) => o.code)).toEqual(["page", "sheet", "ream"]);
    expect(options[0].label).toBe("page");
    expect(options.some((o) => o.code === "pc")).toBe(false);
  });

  it("prices the chosen UOM from the item price basis, both ways", () => {
    // 500 per page -> 1000 per sheet (inverse of the 0.5 quantity factor).
    expect(priceForCartUnit(print, "sheet", [], uoms)).toBe(1000);
    expect(priceForCartUnit(print, "page", [], uoms)).toBe(500);
    expect(priceForCartUnit(print, "pc", [], uoms)).toBeNull();
  });

  it("honours an explicit conversion row when no category ratios apply", () => {
    const conversions = [{ fromUnit: "page", toUnit: "sheet", factor: 0.25 }];
    expect(priceForCartUnit(print, "sheet", conversions, [])).toBe(2000);
    expect(
      cartLineUnitOptions(print, conversions, []).map((o) => o.code),
    ).toContain("sheet");
  });

  it("does not round the converted price: identity is exact and thirds stay proportional", () => {
    // A price with more than 2dp (3-4dp shops) must survive a switch away
    // and back unchanged - rounding to cents turned 10.999 into 11.
    const odd = item({ id: "odd", price: 10.999, priceUom: "pc", saleUnit: "pc", baseUnit: "pc" });
    expect(priceForCartUnit(odd, "pc", [], [])).toBe(10.999);
    // 1,000 per box of 3 is 333.333... per piece; 3 pieces must total the
    // box price again, not 999.99.
    const box = item({ id: "box3", price: 1000, priceUom: "box", saleUnit: "box", baseUnit: "pc" });
    const convs = [{ fromUnit: "box", toUnit: "pc", factor: 3 }];
    const perPc = priceForCartUnit(box, "pc", convs, []);
    expect(perPc).toBeCloseTo(1000 / 3, 9);
    expect((perPc ?? 0) * 3).toBeCloseTo(1000, 9);
  });

  it("prices from the sale unit, not a stale priceUom that differs from it", () => {
    // Stored price is canonical per sale unit (ItemModal saves
    // priceUom := saleUnit; POS rings item.price in saleUnit), so a legacy
    // priceUom label must not become the conversion basis.
    const legacy = item({
      id: "legacy",
      price: 500,
      priceUom: "page",
      saleUnit: "sheet",
      baseUnit: "sheet",
    });
    expect(priceForCartUnit(legacy, "sheet", [], uoms)).toBe(500);
    // 1 sheet = 2 pages, so per page is half the per-sheet price.
    expect(priceForCartUnit(legacy, "page", [], uoms)).toBe(250);
  });

  it("only offers units reachable from the sale/price basis", () => {
    // Sale and base in disconnected components (legacy misconfiguration):
    // base-component units cannot be repriced from the sale basis and must
    // not be offered with the old price kept under a new unit label.
    const split = item({ id: "split", price: 100, saleUnit: "pc", baseUnit: "sheet" });
    expect(cartLineUnitOptions(split, [], uoms).map((o) => o.code)).toEqual(["pc"]);
    expect(priceForCartUnit(split, "sheet", [], uoms)).toBeNull();
  });

  it("honours item-local unit ratios as edges, in the right direction", () => {
    // 1 box = 12 pc by the item's own units[] ratio (no conversion rows).
    const boxed = item({
      id: "boxed",
      price: 1200,
      priceUom: "box",
      saleUnit: "box",
      baseUnit: "pc",
      units: [
        { code: "box", label: "Box", ratio: 12 },
        { code: "pc", label: "Piece", ratio: 1 },
      ],
    });
    expect(cartLineUnitOptions(boxed, [], []).map((o) => o.code)).toEqual(["box", "pc"]);
    // Money converts inversely: 1,200/box is 100/pc, not 14,400.
    expect(priceForCartUnit(boxed, "pc", [], [])).toBe(100);
    expect(priceForCartUnit(boxed, "box", [], [])).toBe(1200);
  });

  it("prices through a reverse-only conversion row", () => {
    // Only sheet -> page exists; page pricing derives it in reverse.
    const sheetItem = item({ id: "s1", price: 500, saleUnit: "sheet", baseUnit: "sheet" });
    const convs = [{ fromUnit: "sheet", toUnit: "page", factor: 2 }];
    expect(priceForCartUnit(sheetItem, "page", convs, [])).toBe(250);
    expect(cartLineUnitOptions(sheetItem, convs, []).map((o) => o.code))
      .toContain("page");
  });

  it("prices multi-hop conversions and lists their endpoints", () => {
    const convs = [
      { fromUnit: "ream", toUnit: "sheet", factor: 500 },
      { fromUnit: "sheet", toUnit: "page", factor: 2 },
    ];
    const reamItem = item({ id: "r1", price: 1000, saleUnit: "ream", baseUnit: "ream" });
    // 1 ream = 1,000 pages, so per page is 1.
    expect(priceForCartUnit(reamItem, "page", convs, [])).toBe(1);
    expect(cartLineUnitOptions(reamItem, convs, []).map((o) => o.code))
      .toContain("page");
  });

  it("zero price converts to zero in a related unit; unknown codes stay null", () => {
    const free = item({ id: "free", price: 0, priceUom: "page", saleUnit: "page", baseUnit: "page" });
    expect(priceForCartUnit(free, "sheet", [], uoms)).toBe(0);
    expect(priceForCartUnit(free, "furlong", [], uoms)).toBeNull();
  });

  it("falls back to the base unit when there is no sale unit", () => {
    const noSale = item({ id: "ns", price: 500, saleUnit: null, baseUnit: "sheet" });
    expect(priceForCartUnit(noSale, "page", [], uoms)).toBe(250);
    expect(cartLineUnitOptions(noSale, [], uoms)[0].code).toBe("sheet");
  });

  it("keeps sale-unit casing, dedupes case variants, and prices case-insensitively", () => {
    const cased = item({ id: "cased", price: 500, saleUnit: "Sheet", baseUnit: "sheet" });
    const codes = cartLineUnitOptions(cased, [], uoms).map((o) => o.code);
    // POS compares the option code with the line's raw unit (saleUnit), so
    // the sale slot must keep its stored casing - and appear exactly once.
    expect(codes).toEqual(["Sheet", "page", "ream"]);
    expect(priceForCartUnit(cased, "SHEET", [], uoms)).toBe(500);
  });

  it("offers and prices nothing for an item with no units at all", () => {
    const bare = item({ id: "bare", price: 100, saleUnit: null, baseUnit: "" });
    expect(cartLineUnitOptions(bare, [], uoms)).toEqual([]);
    expect(priceForCartUnit(bare, "pc", [], uoms)).toBeNull();
  });
});

describe("producibleFromBOM", () => {
  it("converts a BOM line stated in pages against sheet-based paper", () => {
    // The duplex print case: 736.5 sheets on hand, BOM says "1 page" of
    // paper per printed page, toner 1473 impressions. Capacity must read
    // 1473 pages (736.5 sheets x 2), not 736.
    const paper = item({
      id: "paper",
      name: "A4 Paper",
      stock: 736.5,
      baseUnit: "sheet",
      saleUnit: "sheet",
      units: [
        { code: "sheet", label: "Sheet", ratio: 1 },
        { code: "ream", label: "Ream (500)", ratio: 500 },
      ],
      itemType: "material",
    });
    const toner = item({
      id: "toner",
      name: "Toner Color",
      stock: 1473,
      baseUnit: "impression",
      units: [{ code: "impression", label: "Impression", ratio: 1 }],
      itemType: "material",
    });
    const print = item({
      id: "print",
      name: "A4 Print CLR - B2B",
      baseUnit: "page",
      saleUnit: "page",
      units: [{ code: "page", label: "Page", ratio: 1 }],
      bom: [
        { materialId: "paper", qty: 1, unit: "page" },
        { materialId: "toner", qty: 1, unit: "impression" },
      ],
    });
    const catalog = [paper, toner, print];
    const paperUoms = [
      { code: "sheet", discrete: true, categoryId: "paper", ratio: 1 },
      { code: "page", discrete: true, categoryId: "paper", ratio: 0.5 },
    ];
    // Via same-category reference ratios (no explicit conversion rows).
    expect(producibleFromBOM(print, catalog, [], [], paperUoms).qty).toBe(1473);
    // Via an explicit conversion row instead.
    expect(
      producibleFromBOM(print, catalog, [], [
        { fromUnit: "page", toUnit: "sheet", factor: 0.5 },
      ], []).qty,
    ).toBe(1473);
    // Consumption mirrors capacity: 1473 pages take 736.5 sheets.
    const deltas = decrementStock(
      [{ itemId: "print", qty: 1473 } as SaleLine],
      catalog,
      [],
      paperUoms,
    );
    expect(deltas.find((d) => d.id === "paper")?.newStock).toBeCloseTo(0, 6);
    expect(deltas.find((d) => d.id === "toner")?.newStock).toBe(0);
  });

  it("returns limiting component", () => {
    const a = item({ id: "a", name: "A", stock: 10 });
    const b = item({ id: "b", name: "B", stock: 5 });
    const p = item({ id: "p", bom: [{ materialId: "a", qty: 2 }, { materialId: "b", qty: 2 }] });
    const r = producibleFromBOM(p, [a, b, p]);
    expect(r.qty).toBe(2);
    expect(r.limiting?.materialId).toBe("b");
  });
});

describe("restoreStock (voided sale)", () => {
  it("adds a simple line back and mirrors the deduction exactly", () => {
    const a = item({ id: "a", stock: 10 });
    const sold = decrementStock([{ itemId: "a", qty: 3 } as SaleLine], [a]);
    expect(sold).toEqual([{ id: "a", newStock: 7 }]);
    const back = restoreStock([{ itemId: "a", qty: 3 } as SaleLine], [{ ...a, stock: 7 }]);
    expect(back).toEqual([{ id: "a", newStock: 10, qty: 3 }]);
  });

  it("uses the line's stamped unit factor instead of today's conversion table", () => {
    const a = item({ id: "a", stock: 0, baseUnit: "sheet", saleUnit: "ream" });
    // 10 reams were sold at a stamped factor of 500; conversions have since
    // changed to 250 and must not alter what a historical void restores.
    const back = restoreStock(
      [{ itemId: "a", qty: 10, unit: "ream", unitFactor: 500 } as SaleLine],
      [a],
      [{ fromUnit: "ream", toUnit: "sheet", factor: 250 }]
    );
    expect(back).toEqual([{ id: "a", newStock: 5000, qty: 5000 }]);
  });

  it("returns BOM components, not the assembled product", () => {
    const mat = item({ id: "m", stock: 0, baseUnit: "sheet" });
    const prod = item({
      id: "p",
      stock: 0,
      baseUnit: "box",
      bom: [{ materialId: "m", qty: 1, unit: "ream" }],
    });
    const convs = [{ fromUnit: "ream", toUnit: "sheet", factor: 500 }];
    const back = restoreStock(
      [{ itemId: "p", qty: 2, unit: "box" } as SaleLine],
      [mat, prod],
      convs
    );
    expect(back.find((u) => u.id === "m")?.newStock).toBe(1000);
    expect(back.find((u) => u.id === "p")).toBeUndefined();
  });

  it("ignores lines whose item no longer exists", () => {
    const back = restoreStock([{ itemId: "gone", qty: 4 } as SaleLine], []);
    expect(back).toEqual([]);
  });
});

describe("decrementStock", () => {
  it("decrements simple items", () => {
    const a = item({ id: "a", stock: 10 });
    const out = decrementStock([{ itemId: "a", qty: 3 } as SaleLine], [a]);
    expect(out).toEqual([{ id: "a", newStock: 7 }]);
  });

  it("converts sale UOM to base via the central engine (10 Reams -> 5000 Sheets)", () => {
    const a = item({ id: "a", stock: 5000, baseUnit: "sheet", saleUnit: "ream" });
    const convs = [{ fromUnit: "ream", toUnit: "sheet", factor: 500 }];
    const out = decrementStock(
      [{ itemId: "a", qty: 10, unit: "ream" } as SaleLine],
      [a],
      convs
    );
    expect(out).toEqual([{ id: "a", newStock: 0 }]);
  });

  it("falls back to 1:1 when no conversion path exists", () => {
    const a = item({ id: "a", stock: 10, baseUnit: "sheet", saleUnit: "ream" });
    const out = decrementStock(
      [{ itemId: "a", qty: 3, unit: "ream" } as SaleLine],
      [a],
      []
    );
    expect(out).toEqual([{ id: "a", newStock: 7 }]);
  });

  it("scales BOM lines in transaction units, converts once to base", () => {
    const mat = item({ id: "m", stock: 1000, baseUnit: "sheet" });
    // 1 ream of material per box sold; ream -> sheet = 500.
    const prod = item({
      id: "p",
      stock: 0,
      baseUnit: "box",
      bom: [{ materialId: "m", qty: 1, unit: "ream" }],
    });
    const convs = [{ fromUnit: "ream", toUnit: "sheet", factor: 500 }];
    const out = decrementStock(
      [{ itemId: "p", qty: 2, unit: "box" } as SaleLine],
      [mat, prod],
      convs
    );
    // 2 boxes x 1 ream = 2 reams = 1000 sheets -> stock 0.
    expect(out.find((u) => u.id === "m")?.newStock).toBe(0);
  });
});

describe("convertUnit delegation", () => {
  it("resolves multi-level paths through the central engine", async () => {
    const { convertUnit } = await import("@/lib/pos");
    const convs = [
      { fromUnit: "ream", toUnit: "sheet", factor: 500 },
      { fromUnit: "sheet", toUnit: "page", factor: 2 },
    ];
    expect(convertUnit(1, "ream", "page", convs)).toBe(1000);
    expect(convertUnit(1, "ream", "kg", convs)).toBe(1); // fallback 1:1
  });
});
