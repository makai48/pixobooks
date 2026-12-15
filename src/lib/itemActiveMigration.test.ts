import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000008_item_active_flag.sql",
  ),
  "utf8",
);

describe("item deactivation migration", () => {
  it("adds the flag additively with an active default", () => {
    expect(sql).toContain("add column if not exists is_active boolean default true");
    expect(sql).toContain("set not null");
  });

  it("backfills any null before enforcing not null", () => {
    expect(sql).toContain(
      "update public.items set is_active = true where is_active is null",
    );
  });

  it("reloads the PostgREST schema cache so the column is visible at once", () => {
    expect(sql).toContain("notify pgrst, 'reload schema'");
  });

  it("prints a verdict row the SQL editor run can be checked against", () => {
    expect(sql).toContain("column_present");
    expect(sql).toContain("inactive_count");
  });
});
