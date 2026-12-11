import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000005_daily_balancing_close_lock.sql",
  ),
  "utf8",
);

describe("daily balancing close lock contracts", () => {
  it("installs a database guard for the cash and inventory transaction tables", () => {
    expect(migration).toContain(
      "create or replace function public.guard_daily_balancing_closed_period()",
    );
    expect(migration).toContain("before delete or update");
    for (const table of [
      "daily_balancing",
      "sales",
      "sale_payments",
      "expenses",
      "bank_deposits",
      "purchase_orders",
      "stock_movements",
      "stock_adjustments",
      "supplier_ledger_entries",
      "payment_channel_entries",
    ]) {
      expect(migration).toContain(`'${table}'`);
    }
  });

  it("never deletes a balancing snapshot and closes records by business date", () => {
    expect(migration).toContain(
      "Daily balancing snapshots cannot be deleted",
    );
    expect(migration).toContain("public.daily_balancing_closed_through");
    expect(migration).toContain("public.daily_balancing_locked_at");
    expect(migration).toContain("v_old_date < v_closed");
    expect(migration).toContain("v_old_ts <= v_locked_at");
  });

  it("blocks monetary rewrites, not harmless notes edits", () => {
    expect(migration).toContain(
      "Records in a daily-balanced period cannot have monetary or date fields changed",
    );
    expect(migration).toContain("(v_old->'amount') is distinct from (v_new->'amount')");
    expect(migration).toContain("(v_old->'expense_date') is distinct from (v_new->'expense_date')");
    expect(migration).toContain("(v_old->'deposited_at') is distinct from (v_new->'deposited_at')");
    expect(migration).toContain("Earlier daily balancing snapshots cannot be rewritten");
    expect(migration).toContain("app.receive_settled_rpc");
  });

  it("keeps the migration schema-defensive", () => {
    expect(migration).toContain("to_regclass('public.' || t)");
    expect(migration).toContain("revoke truncate");
    expect(migration).not.toContain("max(uuid)");
  });
});
