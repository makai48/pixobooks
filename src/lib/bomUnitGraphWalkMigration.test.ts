import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000017_bom_unit_graph_walk.sql",
  ),
  "utf8",
);

describe("BOM unit graph walk migration", () => {
  it("walks the conversion graph multi-hop in either direction", () => {
    expect(sql).toContain("with recursive walk(code, factor, depth)");
    expect(sql).toContain("union all");
    expect(sql).toContain("1 / uc.factor");
    expect(sql).toContain("order by depth, factor");
  });

  it("keeps the category-ratio fallback after the walk", () => {
    expect(sql).toContain("fu.ratio / bu.ratio into v_ratio");
  });

  it("keeps the service skip", () => {
    expect(sql).toContain("product_category' = 'service'");
  });
});
