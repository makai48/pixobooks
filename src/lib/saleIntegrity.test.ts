import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261210000003_sale_authorization_and_integrity.sql",
  ),
  "utf8",
);

const saleWrite = readFileSync(
  path.resolve(process.cwd(), "src/lib/saleWrite.ts"),
  "utf8",
);

describe("sale authorization and integrity contracts", () => {
  it("removes member-wide direct ledger writes", () => {
    expect(migration).toContain("revoke insert, update, delete on public.sales");
    expect(migration).toContain("sales_permission_read");
    expect(migration).toContain("items_permission_insert");
    expect(migration).toContain("purchase_orders_permission_delete");
    expect(migration).toContain("held_tickets_permission_insert");
  });

  it("requires POS permission and derives the sale contract on the server", () => {
    expect(migration).toContain("public.has_business_permission(v_business, 'pos.sell')");
    expect(migration).toContain("Sale totals do not match the server calculation");
    expect(migration).toContain("'cashier_id', v_uid");
    expect(migration).toContain("Loyalty redemption exceeds the payable basket value");
    expect(migration).toContain("where id = v_customer");
  });

  it("turns a mismatched duplicate number into a conflict", () => {
    expect(migration).toContain("Sale document conflict: number already belongs to a different sale");
    expect(saleWrite).toContain("Sale document conflict: this document number belongs to a different sale");
    expect(saleWrite).toContain("sameLines");
  });
});
