import { describe, expect, it } from "vitest";
import { isServiceItem, tracksStock } from "@/lib/itemKind";

describe("item kind", () => {
  it("recognises a service whatever its stock itemType", () => {
    expect(isServiceItem({ productCategory: "service", itemType: "ready" })).toBe(true);
    expect(isServiceItem({ productCategory: "goods", itemType: "ready" })).toBe(false);
    expect(isServiceItem({ productCategory: null })).toBe(false);
    expect(isServiceItem(null)).toBe(false);
    expect(isServiceItem(undefined)).toBe(false);
  });

  it("never tracks stock for a service", () => {
    expect(tracksStock({ productCategory: "service", itemType: "ready" })).toBe(false);
    expect(tracksStock({ productCategory: "service", itemType: "material" })).toBe(false);
  });

  it("tracks stock for stocked item types", () => {
    expect(tracksStock({ productCategory: "goods", itemType: "ready" })).toBe(true);
    expect(tracksStock({ productCategory: "goods", itemType: "material" })).toBe(true);
    expect(tracksStock({ productCategory: "goods", itemType: "intermediate" })).toBe(true);
  });

  it("does not track stock for manufactured products or kits", () => {
    expect(tracksStock({ productCategory: "goods", itemType: "product" })).toBe(false);
    expect(tracksStock({ productCategory: "kit", itemType: "product" })).toBe(false);
  });
});
