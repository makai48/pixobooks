import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000013_print_uom_seed.sql",
  ),
  "utf8",
);

describe("print UOM seed migration", () => {
  it("seeds the paper-family ratios (sheet 1, page 0.5, ream 500)", () => {
    expect(sql).toContain("when 'sheet' then 1");
    expect(sql).toContain("when 'page' then 0.5");
    expect(sql).toContain("when 'ream' then 500");
  });

  it("seeds explicit page->sheet and ream->sheet conversions", () => {
    expect(sql).toContain("('page', 'sheet', 0.5)");
    expect(sql).toContain("('ream', 'sheet', 500)");
  });

  it("guards inserts with NOT EXISTS, never ON CONFLICT targets (42P10 drift)", () => {
    expect(sql).not.toMatch(/on conflict\s*(\(|do\b)/i);
    expect(sql).toContain("where not exists");
  });

  it("ensures the impression UOM exists in the ink family", () => {
    expect(sql).toContain("('impression', 'Impression', true)");
    expect(sql).toContain("lower(u.code) = 'impression'");
  });
});
