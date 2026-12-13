import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000011_notification_whole_kind.sql",
  ),
  "utf8",
);

const CONDITION_KINDS = [
  "stock.low",
  "stock.take.due",
  "po.progress",
  "po.overdue",
  "po.draft.stale",
  "closing.due",
  "closing.variance",
  "drawings.exceed.expenses",
  "client.invoice.overdue",
  "quote.stale",
  "staff.approval.pending",
  "attendance.missing",
];

describe("whole-kind notification resolution migration contracts", () => {
  it("dismisses the whole kind on resolution, not only today's bucket", () => {
    for (const kind of CONDITION_KINDS) {
      expect(migration).toContain(`perform public.dismiss_notifications_for(v_business, '${kind}:');`);
    }
    expect(migration.split("perform public.dismiss_notifications_for(v_business, '").length - 1).toBe(12);
    // No today/month-scoped dismissal prefixes remain.
    expect(migration).not.toMatch(/dismiss_notifications_for\(v_business, '[^']+:' \|\|/);
  });

  it("supersedes older rows whenever a kind fires, keeping the current key", () => {
    expect(migration).toContain("create or replace function public.dismiss_notifications_except(p_business uuid, p_prefix text, p_keep_key text)");
    expect(migration).toContain("and dedupe_key <> p_keep_key");
    expect(migration.split("perform public.dismiss_notifications_except(v_business, '").length - 1).toBe(12);
    for (const kind of CONDITION_KINDS) {
      expect(migration).toContain(`perform public.dismiss_notifications_except(v_business, '${kind}:',`);
    }
  });

  it("never dismisses rows the user has already read", () => {
    expect(migration).toContain("and read_at is null");
    expect(migration).toContain("and dismissed_at is null");
  });

  it("sweeps immediately at apply time", () => {
    expect(migration).toContain("perform public.evaluate_notification_rules(null);");
    expect(migration).toContain("supersede_helper_ready");
  });
});
