import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000010_payment_method_checks.sql",
  ),
  "utf8",
);

describe("payment method checks migration", () => {
  it("finds drifted checks by definition, not by name", () => {
    expect(sql).toContain("pg_get_constraintdef(oid) like '%payment_method%'");
    expect(sql).toContain("'public.sales'::regclass");
    expect(sql).toContain("'public.sale_payments'::regclass");
    expect(sql).toContain("'public.expenses'::regclass");
    expect(sql).toContain("'public.purchase_orders'::regclass");
  });

  it("re-adds sales/sale_payments/expenses checks including mobile_money", () => {
    expect(sql).toContain("sales_payment_method_check");
    expect(sql).toContain("sale_payments_payment_method_check");
    expect(sql).toContain("expenses_payment_method_check");
    expect(sql).toContain("'mobile_money', 'momo'");
  });

  it("drops the descriptive purchase_orders check without replacing it", () => {
    const adds = sql.match(/add constraint/g) || [];
    expect(adds).toHaveLength(3);
  });
});
