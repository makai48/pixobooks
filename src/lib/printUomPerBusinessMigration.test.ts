import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000014_print_uom_per_business.sql",
  ),
  "utf8",
);

describe("print UOM per-business seed migration", () => {
  it("stamps every business's own categories, UOMs and conversions", () => {
    expect(sql).toContain("from public.businesses b");
    expect(sql).toContain("cross join (values");
    expect(sql).toContain("'page', 'sheet', 0.5");
    expect(sql).toContain("when 'page' then 0.5");
  });

  it("adopts orphaned null-business rows into the oldest business", () => {
    expect(sql).toContain("where u.business_id is null");
    expect(sql).toContain("order by created_at limit 1");
  });

  it("never uses ON CONFLICT targets (deployed indexes drift)", () => {
    expect(sql).not.toMatch(/on conflict\s*(\(|do\b)/i);
    expect(sql).toContain("where not exists");
  });
});
