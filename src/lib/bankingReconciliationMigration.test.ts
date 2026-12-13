import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000016_banking_reconciliation.sql",
  ),
  "utf8",
);

describe("banking reconciliation migration contracts", () => {
  it("creates append-only journals with member-scoped reads", () => {
    expect(migration).toContain("create table if not exists public.banking_reconciliations");
    expect(migration).toContain("create table if not exists public.daily_balancing_revisions");
    expect(migration).toContain("alter table public.banking_reconciliations enable row level security");
    expect(migration).toContain("revoke insert, update, delete on public.banking_reconciliations from anon, authenticated");
    expect(migration).toContain("create trigger banking_reconciliations_append_only");
    expect(migration).toContain("create trigger daily_balancing_revisions_append_only");
    expect(migration).toContain("records are append-only");
  });

  it("refuses every banking-entry update/delete and snapshot rewrite", () => {
    expect(migration.split("Banking entries are immutable; post a reconciliation instead").length - 1).toBe(2);
    expect(migration).toContain("(v_old - 'updated_at') is distinct from (v_new - 'updated_at')");
    expect(migration).toContain("Daily balancing snapshots are immutable");
    expect(migration).toContain("Daily balancing snapshots cannot be deleted");
  });

  it("gates the RPC on the dedicated permission, not manager membership", () => {
    expect(migration).toContain("create or replace function public.post_banking_reconciliation");
    expect(migration).toContain("'finance.bank.reconcile' = any(public.profile_permission_list(v_uid))");
    expect(migration).toContain("bm.role in ('owner', 'admin')");
    expect(migration).toContain("finance.bank.reconcile permission required");
    expect(migration).toContain("perform set_config('app.banking_reconciliation_rpc', 'on', true)");
  });

  it("posts only current-dated compensating entries with a reason", () => {
    expect(migration).toContain("Reconciliations must be posted today");
    expect(migration).toContain("A reconciliation reason is required");
    expect(migration).toContain("No change to reconcile");
    expect(migration).toContain("'reconciliation_reversal'");
    expect(migration).toContain("from public.bank_deposits");
    expect(migration).toContain("Reconcile the original banking entry, not a reconciliation entry");
  });

  it("prints a verification row", () => {
    expect(migration).toContain("reconciliations_table_ready");
    expect(migration).toContain("reconciliation_rpc_ready");
    expect(migration).toContain("append_only_trigger_ready");
  });
});
