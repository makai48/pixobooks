import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000001_payment_channel_balance_fix.sql",
  ),
  "utf8",
);

describe("payment channel balance migration", () => {
  it("counts bank card and transfer receipts", () => {
    expect(sql).toContain("in ('card', 'transfer', 'bank')");
  });

  it("counts mobile-money receipts and expenses", () => {
    expect(sql).toContain("in ('mobile_money', 'momo')");
  });

  it("matches payment methods case-insensitively", () => {
    expect(sql).toContain("lower(btrim(coalesce(sp.payment_method, '')))");
    expect(sql).toContain("lower(btrim(coalesce(s.payment_method, '')))");
    expect(sql).toContain("lower(btrim(coalesce(e.payment_method, '')))");
  });

  it("keeps the balance function private to the settlement writers", () => {
    expect(sql).toContain(
      "revoke all on function public.payment_channel_balance(uuid) from public, anon, authenticated",
    );
  });
});
