import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(path.resolve(process.cwd(), rel), "utf8");

const migration = read(
  "supabase/migrations/20261213000001_expenses_table_privileges_repair.sql",
);
const useExpenses = read("src/hooks/useExpenses.ts");
const useStaffAllowances = read("src/hooks/useStaffAllowances.ts");
const useItems = read("src/hooks/useItems.ts");

describe("expenses table privilege repair contracts", () => {
  it("grants CRUD to authenticated and removes direct anon access", () => {
    expect(migration).toContain(
      "grant select, insert, update, delete on public.expenses",
    );
    expect(migration).toContain("to authenticated, service_role");
    expect(migration).toContain(
      "revoke select, insert, update, delete, truncate",
    );
    expect(migration).toContain("on public.expenses from anon");
    expect(migration).not.toContain("to anon");
    expect(migration).not.toContain("TO anon;");
  });

  it("re-asserts membership and branch RLS instead of relying on grants alone", () => {
    expect(migration).toContain(
      "alter table public.expenses enable row level security",
    );
    expect(migration).toContain("expenses_tenant_read");
    expect(migration).toContain("public.is_member(business_id)");
    expect(migration).toContain("public.member_branch(business_id)");
    expect(migration).toContain(
      "has_table_privilege('anon', 'public.expenses', 'INSERT')",
    );
  });

  it("does not widen direct DML on server-managed tables", () => {
    expect(migration).not.toMatch(/grant[\s\S]*?on public\.(sales|stock_movements|sale_payments)\b/i);
  });

  it("every expense writer checks the session and explains the failure", () => {
    expect(useExpenses).toContain("await requireWriteSession();");
    expect(useExpenses).toContain("explainWriteError(error");
    expect(useStaffAllowances).toContain("await requireWriteSession();");
    expect(useStaffAllowances).toContain("explainWriteError(error");
    // The item path keeps the same guarantee through the shared helper.
    expect(useItems).toContain("await requireWriteSession(ITEM_SESSION_MESSAGE);");
  });

  it("never tells anyone to grant anon", () => {
    for (const source of [useExpenses, useStaffAllowances, useItems]) {
      expect(source).not.toMatch(/GRANT\s+[A-Z ,]+\s+ON\s+public\.\w+\s+TO\s+anon/i);
    }
  });
});
