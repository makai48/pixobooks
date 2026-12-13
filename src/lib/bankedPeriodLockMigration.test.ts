import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000009_banked_period_full_lock.sql",
  ),
  "utf8",
);
const normalized = migration.replace(/\s+/g, " ");

describe("banked-period full lock migration contracts", () => {
  it("freezes every locked row on update, not only monetary fields", () => {
    expect(migration).toContain("create or replace function public.guard_daily_balancing_closed_period()");
    expect(migration).toContain("cannot be changed; post a current-dated correction instead");
    // The old monetary-only update path is gone.
    expect(migration).not.toContain("v_monetary_changed");
    expect(migration).not.toContain("before delete or update on public");
  });

  it("blocks backdated inserts into a banked period", () => {
    expect(migration).toContain("before insert or update or delete on public.%I");
    expect(migration).toContain("cannot be backdated into it");
    expect(migration).toContain("TG_OP = 'INSERT'");
  });

  it("freezes the latest snapshot as well as earlier ones", () => {
    expect(normalized).toContain("::date <= v_closed");
    expect(migration).toContain("Daily balancing snapshots cannot be rewritten once banked");
    expect(migration).toContain("Daily balancing snapshots cannot be deleted");
  });

  it("exempts only the sanctioned writers, by their own GUC marks", () => {
    expect(migration).toContain("current_setting('app.sale_void_rpc', true)");
    expect(migration).toContain("current_setting('app.sale_payment_rpc', true)");
    expect(migration).toContain("current_setting('app.receive_po_rpc', true)");
    expect(migration).toContain("current_setting('app.receive_settled_rpc', true)");
  });

  it("marks add_sale_payment without changing its behaviour", () => {
    expect(migration).toContain("perform set_config('app.sale_payment_rpc', 'on', true);");
    expect(migration).toContain("Payment must be greater than zero and no greater than the outstanding balance");
    expect(migration).toContain(
      "grant execute on function public.add_sale_payment(uuid, numeric, text, text, text, text, text)",
    );
  });

  it("keeps the delete lock and the verdict checks", () => {
    expect(migration).toContain("cannot be deleted");
    expect(migration).toContain("insert_guard_ready");
    expect(migration).toContain("core_close_guards_installed");
  });
});
