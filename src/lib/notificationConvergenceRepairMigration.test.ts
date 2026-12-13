import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000014_notification_convergence_repair.sql",
  ),
  "utf8",
);

describe("notification convergence repair migration contracts", () => {
  it("replaces create_notification with update-in-place conflict handling", () => {
    expect(migration).toContain("on conflict (business_id, user_id, dedupe_key) do update");
    expect(migration).toContain("title = excluded.title");
    expect(migration).toContain("meta = excluded.meta");
    expect(migration).toContain("read_at = null");
    expect(migration).toContain("dismissed_at = null");
  });

  it("allows migration-time evaluation across all businesses", () => {
    expect(migration).toContain("v_migration boolean");
    expect(migration).toContain("v_service or v_migration or public.is_member(b.id)");
    expect(migration).toContain("set_config('pixo.notification_migration', '1', true)");
    expect(migration).toContain("perform public.evaluate_notification_rules(null)");
    expect(migration).toContain("notification migration sweep failed");
  });

  it("clears read and unread historical rows", () => {
    const helperSection = migration.slice(
      0,
      migration.indexOf("create or replace function public.create_notification"),
    );
    expect(helperSection).not.toContain("read_at is null");
    expect(helperSection).not.toContain("and dismissed_at is null");
    expect(helperSection).toContain("left(dedupe_key, length(p_prefix)) = p_prefix");
  });

  it("keeps the single-live-key evaluator contract", () => {
    expect(migration.split("perform public.dismiss_notifications_for(v_business, '").length - 1).toBe(12);
    expect(migration.split("perform public.dismiss_notifications_except(v_business, '").length - 1).toBe(14);
  });
});
