import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000013_notification_single_live_alert.sql",
  ),
  "utf8",
);

describe("single live alert migration contracts", () => {
  it("clears read and unread rows alike", () => {
    // Neither helper may keep rows merely because they were read.
    expect(migration).not.toContain("read_at is null");
    expect(migration).toContain("and dismissed_at is null");
    expect(migration).toContain("create or replace function public.dismiss_notifications_for(p_business uuid, p_prefix text)");
    expect(migration).toContain("create or replace function public.dismiss_notifications_except(p_business uuid, p_prefix text, p_keep_key text)");
    expect(migration).toContain("and dedupe_key <> p_keep_key");
  });

  it("leaves exactly one live alert per kind", () => {
    expect(migration.split("perform public.dismiss_notifications_for(v_business, '").length - 1).toBe(12);
    expect(migration.split("perform public.dismiss_notifications_except(v_business, '").length - 1).toBe(14);
  });

  it("supersedes prior months for the achievement kinds too", () => {
    expect(migration).toContain("perform public.dismiss_notifications_except(v_business, 'sales.peak.month:', 'sales.peak.month:' || v_month);");
    expect(migration).toContain("perform public.dismiss_notifications_except(v_business, 'sales.top.customer:', 'sales.top.customer:' || v_month);");
  });

  it("sweeps at apply time", () => {
    expect(migration).toContain("perform public.evaluate_notification_rules(null);");
    expect(migration).toContain("dismiss_helper_ready");
    expect(migration).toContain("supersede_helper_ready");
  });
});
