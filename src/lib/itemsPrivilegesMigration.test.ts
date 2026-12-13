import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000006_items_table_privileges_repair.sql",
  ),
  "utf8",
);

const useItems = readFileSync(
  path.resolve(process.cwd(), "src/hooks/useItems.ts"),
  "utf8",
);

describe("items table privilege repair contracts", () => {
  it("grants CRUD to authenticated and removes direct anon access", () => {
    expect(migration).toContain(
      "grant select, insert, update, delete on public.items",
    );
    expect(migration).toContain("to authenticated, service_role");
    expect(migration).toContain(
      "revoke select, insert, update, delete, truncate",
    );
    expect(migration).toContain("on public.items from anon");
    expect(migration).not.toContain("to anon");
  });

  it("re-asserts permission-scoped RLS instead of relying on grants alone", () => {
    expect(migration).toContain("alter table public.items enable row level security");
    expect(migration).toContain("items_permission_update");
    expect(migration).toContain("'inventory.edit'");
    expect(migration).toContain("'inventory.import'");
    expect(migration).toContain("has_table_privilege('anon', 'public.items', 'UPDATE')");
  });

  it("fails item writes with a sign-in message when the session is gone", () => {
    expect(useItems).toContain("async function requireSignedInSession()");
    expect(useItems).toContain("Your session has expired. Sign in again, then save the item.");
    expect(useItems).toContain("await requireSignedInSession();");
    expect(useItems).not.toContain("GRANT SELECT, UPDATE ON public.items TO anon");
  });
});
