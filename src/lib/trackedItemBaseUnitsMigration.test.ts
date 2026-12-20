import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000018_tracked_item_base_units.sql",
  ),
  "utf8",
);

describe("tracked item base units migration", () => {
  it("re-bases to sale else purchase with the resolved factor", () => {
    expect(sql).toContain("coalesce(nullif(i.sale_unit, ''), nullif(i.purchase_unit, ''))");
    expect(sql).toContain("stock = i.stock * r.factor");
    expect(sql).toContain("low_stock_threshold");
  });

  it("goes through the ledger guard GUC instead of fighting it", () => {
    expect(sql).toContain("set_config('app.stock_ledger_rpc', 'on', false)");
    expect(sql).toContain("set_config('app.stock_ledger_rpc', 'off', false)");
  });

  it("widens the consistency view to every item type", () => {
    expect(sql).toContain("create or replace view public.item_uom_inconsistencies");
    expect(sql).toContain("items_still_misbased");
  });

  it("never uses ON CONFLICT targets", () => {
    expect(sql).not.toMatch(/on conflict\s*(\(|do\b)/i);
  });
});
