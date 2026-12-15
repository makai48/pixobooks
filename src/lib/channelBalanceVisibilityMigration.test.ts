import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000002_channel_balance_visibility.sql",
  ),
  "utf8",
);

describe("channel balance visibility migration", () => {
  it("gates balances behind the dedicated permission", () => {
    expect(sql).toContain("'finance.channels.view'");
    expect(sql).toContain("profile_permission_list(auth.uid())");
  });

  it("redacts the balance instead of returning it to uncleared callers", () => {
    expect(sql).toContain("else null");
    expect(sql).toContain("public.payment_channel_balance(c.id)");
  });

  it("keeps the member-only read boundary", () => {
    expect(sql).toContain("public.is_member(p_business)");
    expect(sql).toContain("auth.uid() is not null");
  });
});
