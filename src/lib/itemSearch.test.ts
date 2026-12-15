import { describe, expect, it } from "vitest";
import { itemMatchesQuery } from "@/lib/itemSearch";
import { isActiveItem } from "@/lib/itemKind";

const item = {
  name: "Lux Soap",
  sku: "SOAP-100",
  barcode: "6001234",
  category: "Toiletries",
};

describe("itemMatchesQuery", () => {
  it("matches name, SKU, barcode and category case-insensitively", () => {
    expect(itemMatchesQuery(item, "lux")).toBe(true);
    expect(itemMatchesQuery(item, "SOAP-1")).toBe(true);
    expect(itemMatchesQuery(item, "60012")).toBe(true);
    expect(itemMatchesQuery(item, "toiletries")).toBe(true);
  });

  it("trims the query and matches everything when it is blank", () => {
    expect(itemMatchesQuery(item, "  soap-100  ")).toBe(true);
    expect(itemMatchesQuery(item, "")).toBe(true);
    expect(itemMatchesQuery(item, "   ")).toBe(true);
    expect(itemMatchesQuery(null, "")).toBe(true);
  });

  it("rejects non-matching text", () => {
    expect(itemMatchesQuery(item, "detergent")).toBe(false);
  });

  it("also searches snapshot text passed as extraText", () => {
    // A PO line keeps the name it was raised under, even after a rename.
    expect(itemMatchesQuery(item, "glycerine bar", "Glycerine Bar")).toBe(true);
    expect(itemMatchesQuery(undefined, "old name", "Old Name")).toBe(true);
    expect(itemMatchesQuery(undefined, "soap-100")).toBe(false);
  });
});

describe("isActiveItem", () => {
  it("treats only an explicit false as deactivated", () => {
    expect(isActiveItem({ active: false })).toBe(false);
    expect(isActiveItem({ active: true })).toBe(true);
    expect(isActiveItem({ active: null })).toBe(true);
    expect(isActiveItem({})).toBe(true);
    expect(isActiveItem(null)).toBe(true);
    expect(isActiveItem(undefined)).toBe(true);
  });
});
