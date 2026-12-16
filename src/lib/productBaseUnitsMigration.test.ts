import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000015_product_base_units.sql",
  ),
  "utf8",
);

describe("product base units migration", () => {
  it("derives base from sale unit, else purchase unit, for products only", () => {
    expect(sql).toContain("coalesce(nullif(sale_unit, ''), nullif(purchase_unit, ''))");
    expect(sql).toContain("item_type = 'product'");
    expect(sql).toContain("<> 'service'");
  });

  it("never writes the ledger-controlled stock column", () => {
    expect(sql).not.toMatch(/^\s*stock\s*=/m);
    expect(sql).toContain("ledger-controlled");
  });

  it("prints a verdict count of products still mis-based", () => {
    expect(sql).toContain("products_still_misbased");
  });
});
