import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000016_print_uom_self_seed_and_consistency.sql",
    ),
  "utf8",
);

describe("print UOM self-seed and consistency migration", () => {
  it("seeds print UOMs for every future business via trigger", () => {
    expect(sql).toContain("seed_business_print_uoms(p_business uuid)");
    expect(sql).toContain("after insert on public.businesses");
    expect(sql).toContain("trg_seed_business_print_uoms");
  });

  it("exposes a security-invoker inconsistency view", () => {
    expect(sql).toContain("item_uom_inconsistencies");
    expect(sql).toContain("security_invoker = true");
    expect(sql).toContain("product base unit is neither sale nor purchase unit");
    expect(sql).toContain("bom line unit cannot resolve");
  });

  it("guards the view against JSON-null BOMs/units instead of exploding", () => {
    expect(sql).toContain("jsonb_typeof(i.bom) = 'array'");
    expect(sql).toContain("jsonb_typeof(mat.units) = 'array'");
  });

  it("never uses ON CONFLICT targets", () => {
    expect(sql).not.toMatch(/on conflict\s*(\(|do\b)/i);
  });

  it("drops the surviving global conversion-pair index by definition match", () => {
    expect(sql).toContain("pg_get_indexdef(i.indexrelid) not like '%business_id%'");
    expect(sql).toContain("drop index if exists");
  });

  it("adopts orphaned null-business conversion rows into the seeded business", () => {
    expect(sql).toContain("set business_id = p_business");
    expect(sql).toContain("uc.business_id is null");
  });
});
