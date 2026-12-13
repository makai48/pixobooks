import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000007_profile_security_admin_self_repair.sql",
  ),
  "utf8",
);

const employees = readFileSync(
  path.resolve(process.cwd(), "src/pages/Employees.tsx"),
  "utf8",
);

describe("profile security guard admin self-edit repair", () => {
  it("checks workspace-admin rights before rejecting a self-edit", () => {
    const adminCheck = migration.indexOf(
      "v_can_manage := public.can_manage_member(old.id)",
    );
    const selfReject = migration.indexOf(
      "raise exception 'profile security fields can only be changed by an administrator'",
    );
    expect(adminCheck).toBeGreaterThan(-1);
    expect(selfReject).toBeGreaterThan(adminCheck);
    expect(migration).toContain("b.owner_id = v_caller");
    expect(migration).toContain("v_caller_role in ('admin', 'owner')");
  });

  it("treats a NULL pin and an empty pin as the same value", () => {
    expect(migration).toContain(
      "coalesce(new.pin::text, '') is distinct from coalesce(old.pin::text, '')",
    );
    expect(migration).toContain(
      "coalesce(nullif(new.permissions::text, 'null'), '[]')",
    );
  });

  it("only sends role, PIN and active from the profile form when changed", () => {
    expect(employees).toContain(
      "if (form.role !== employee.role) payload.role = form.role;",
    );
    expect(employees).toContain(
      'if ((form.pin || "") !== (employee.pin || "")) payload.pin = form.pin;',
    );
    expect(employees).toContain(
      "if (form.active !== employee.active) payload.active = form.active;",
    );
  });
});
