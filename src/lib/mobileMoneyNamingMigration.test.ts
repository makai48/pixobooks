import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000006_mobile_money_naming_identifiers.sql",
  ),
  "utf8",
);

describe("mobile money naming and identifiers migration", () => {
  it("adds merchant code and registered name columns", () => {
    expect(sql).toContain("add column if not exists merchant_code text");
    expect(sql).toContain("add column if not exists registered_name text");
  });

  it("renames the generic pool to MTN MOMO without changing codes", () => {
    expect(sql).toContain("set name = 'MTN MOMO'");
    expect(sql).toContain("where code = 'mobile_money'");
    expect(sql).toContain("set name = 'MTN Mobile Money'");
    expect(sql).toContain("set name = 'Airtel Money'");
  });

  it("backfills the merchant code from the legacy wallet field", () => {
    expect(sql).toContain("set merchant_code = momo_number");
    expect(sql).toContain("where code = 'mobile_money'");
  });

  it("seeds future businesses with the canonical names", () => {
    expect(sql).toContain("('mobile_money', 'MTN MOMO', 'mobile_money')");
    expect(sql).toContain("('mtn_momo', 'MTN Mobile Money', 'mobile_money')");
    expect(sql).toContain("('airtel_money', 'Airtel Money', 'mobile_money')");
  });
});
