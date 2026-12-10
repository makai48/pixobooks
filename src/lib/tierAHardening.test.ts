import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261210000004_account_readiness_hardening.sql",
  ),
  "utf8",
);

const authorization = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/functions/_shared/authorization.ts",
  ),
  "utf8",
);

const resetRequest = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/functions/request-password-reset/index.ts",
  ),
  "utf8",
);

const authService = readFileSync(
  path.resolve(process.cwd(), "src/lib/auth.ts"),
  "utf8",
);

describe("Tier-A account hardening contracts", () => {
  it("makes account readiness a database permission prerequisite", () => {
    expect(migration).toContain("create or replace function public.account_is_ready()");
    expect(migration).toContain("create or replace function public.assert_account_ready()");
    expect(migration).toContain("if not public.account_is_ready() then return false;");
    expect(migration).toContain("must_change_password");
    expect(migration).toContain("approval_status");
  });

  it("requires role-ranked management for service-role edge actions", () => {
    expect(authorization).toContain("roleRank");
    expect(authorization).toContain("roleRank(row.role) >= 2");
    expect(authorization).toContain("roleRank(row.role) > roleRank");
  });

  it("does not enumerate accounts or implement a forgeable browser lockout", () => {
    expect(resetRequest).toContain("if (!emp) return json({ success: true }, 200);");
    expect(resetRequest).not.toContain("request: existing");
    expect(authService).not.toContain("failed_login_count");
    expect(authService).not.toContain("locked_until");
  });
});
