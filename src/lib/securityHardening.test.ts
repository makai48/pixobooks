import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261210000002_security_profile_and_backup_hardening.sql",
  ),
  "utf8",
);

const employeeHook = readFileSync(
  path.resolve(process.cwd(), "src/hooks/useEmployees.ts"),
  "utf8",
);

const backup = readFileSync(
  path.resolve(process.cwd(), "src/lib/backup.ts"),
  "utf8",
);

const queryPersist = readFileSync(
  path.resolve(process.cwd(), "src/lib/queryPersist.ts"),
  "utf8",
);

describe("security hardening contracts", () => {
  it("blocks self-escalation and preserves password completion", () => {
    expect(migration).toContain("guard_profile_security_fields");
    expect(migration).toContain("self-created profiles cannot grant elevated permissions");
    expect(migration).toContain("complete_password_change");
    expect(migration).toContain("pixo.allow_password_completion");
    expect(migration).toContain(
      "profile security fields can only be changed by an administrator",
    );
  });

  it("keeps private employee data behind an authenticated RPC", () => {
    expect(migration).toContain("revoke select (%I) on public.user_profiles");
    expect(migration).toContain("employee_private_profiles");
    expect(migration).toContain(
      "grant execute on function public.employee_private_profiles",
    );
    expect(employeeHook).toContain("EMPLOYEE_DIRECTORY_COLUMNS");
    expect(employeeHook).not.toContain('from("user_profiles").select("*")');
    expect(queryPersist).toContain("const VERSION = 2");
    expect(queryPersist).not.toContain('  "employees",');
  });

  it("requires a tenant-prefixed backup path and matching storage policy", () => {
    expect(migration).toContain("backup_business_id");
    expect(migration).toContain("bucket_id = 'backups'");
    expect(migration).toContain(
      "public.is_privileged(public.backup_business_id(name))",
    );
    expect(backup).toContain("const businessId = currentBusinessId()");
    expect(backup).toContain(
      "const path = `${businessId}/pixobooks-full-${stamp}.json`",
    );
  });
});
