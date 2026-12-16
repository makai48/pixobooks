import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000012_bom_unit_conversion.sql",
  ),
  "utf8",
);

describe("BOM unit conversion migration", () => {
  it("resolves the BOM-unit factor through units, conversions, then category ratios", () => {
    expect(sql).toContain("from public.unit_conversions uc");
    expect(sql).toContain("select 1 / uc.factor into v_ratio");
    expect(sql).toContain("fu.ratio / bu.ratio into v_ratio");
    expect(sql).toContain("bu.category_id = fu.category_id");
  });

  it("keeps the service skip and missing-component warning", () => {
    expect(sql).toContain("product_category' = 'service'");
    expect(sql).toContain("Skipping missing BOM component");
  });
});
