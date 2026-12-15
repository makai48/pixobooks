import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000007_loyalty_earned_tolerance.sql",
  ),
  "utf8",
);

describe("loyalty earned tolerance migration", () => {
  it("tolerates a one-point float/decimal boundary difference", () => {
    expect(sql).toContain(
      "abs(v_earned - coalesce(nullif(p_sale->>'loyalty_earned', '')::integer, 0)) > 1",
    );
    expect(sql).not.toContain("if v_earned <> coalesce");
  });

  it("still rejects a real loyalty disagreement with 22003", () => {
    expect(sql).toContain("'Loyalty earned does not match the server calculation'");
  });

  it("keeps the server-computed value as the stored one", () => {
    expect(sql).toContain("'loyalty_earned', v_earned");
  });
});
