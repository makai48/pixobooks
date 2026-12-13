import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000010_notification_resolution.sql",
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

describe("notification resolution migration contracts", () => {
  it("dismisses by dedupe prefix, unread rows only", () => {
    expect(migration).toContain("create or replace function public.dismiss_notifications_for(p_business uuid, p_prefix text)");
    expect(migration).toContain("left(dedupe_key, length(p_prefix)) = p_prefix");
    expect(migration).toContain("and read_at is null");
    expect(migration).toContain("and dismissed_at is null");
    expect(migration).not.toMatch(/dedupe_key like/i);
  });

  it("clears every condition rule when its trigger no longer holds", () => {
    expect(migration.split("perform public.dismiss_notifications_for(v_business,").length - 1).toBe(12);
    for (const kind of CONDITION_KINDS) {
      expect(migration).toContain(`perform public.dismiss_notifications_for(v_business, '${kind}:`);
    }
  });

  it("leaves month achievement notes alone", () => {
    expect(migration).not.toContain("perform public.dismiss_notifications_for(v_business, 'sales.peak.month:");
    expect(migration).not.toContain("perform public.dismiss_notifications_for(v_business, 'sales.top.customer:");
  });

  it("attaches the closing.due dismissal to the banked branch", () => {
    expect(migration).toContain(
      "\n        else\n          perform public.dismiss_notifications_for(v_business, 'closing.due:' || v_today::text);",
    );
  });

  it("keeps the evaluator's create paths and error isolation intact", () => {
    for (const kind of CONDITION_KINDS) {
      expect(migration).toContain(`public.create_notification(`);
      expect(migration).toContain(`'${kind}'`);
    }
    expect(migration).toContain("exception when others then");
    expect(migration).toContain("grant execute on function public.evaluate_notification_rules(uuid) to authenticated, service_role;");
  });
});
