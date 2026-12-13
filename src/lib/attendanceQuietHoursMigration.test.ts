import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000015_attendance_quiet_hours.sql",
  ),
  "utf8",
);

describe("attendance quiet-hours migration", () => {
  it("repairs all three quiet-hours sources", () => {
    expect(migration).toContain("update public.notification_kinds");
    expect(migration).toContain("update public.notification_policies");
    expect(migration).toContain("update public.notification_preferences");
    expect(migration.match(/kind = 'attendance\.missing'/g)?.length).toBe(6);
    expect(migration).toContain("quiet_hours_exempt = false");
  });

  it("prints a database verification row", () => {
    expect(migration).toContain("catalogue_not_exempt");
    expect(migration).toContain("policies_not_exempt");
    expect(migration).toContain("preferences_not_exempt");
  });
});
