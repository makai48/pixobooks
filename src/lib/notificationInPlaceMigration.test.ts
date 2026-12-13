import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000012_notification_in_place_updates.sql",
  ),
  "utf8",
);

const COUNT_KINDS = [
  "stock.low",
  "po.progress",
  "po.overdue",
  "po.draft.stale",
  "client.invoice.overdue",
  "quote.stale",
  "staff.approval.pending",
];

describe("in-place notification updates migration contracts", () => {
  it("refreshes the existing row on conflict only when content changed", () => {
    expect(migration).toContain("on conflict (business_id, user_id, dedupe_key) do update");
    expect(migration).not.toContain("on conflict (business_id, user_id, dedupe_key) do nothing");
    expect(migration).toContain("is distinct from");
    expect(migration).toContain("title = excluded.title");
    expect(migration).toContain("meta = excluded.meta");
    expect(migration).toContain("read_at = null");
    expect(migration).toContain("dismissed_at = null");
  });

  it("keeps the count in the content, not in the dedupe key", () => {
    expect(migration).not.toContain("|| ':' || v_count::text");
    for (const kind of COUNT_KINDS) {
      // create dedupe arg + supersede keep-key.
      expect(migration.split(`'${kind}:' || v_today::text`).length - 1).toBe(2);
    }
  });

  it("keeps whole-kind resolution and supersede from migration 11", () => {
    expect(migration.split("perform public.dismiss_notifications_for(v_business, '").length - 1).toBe(12);
    expect(migration.split("perform public.dismiss_notifications_except(v_business, '").length - 1).toBe(12);
  });

  it("sweeps at apply time", () => {
    expect(migration).toContain("perform public.evaluate_notification_rules(null);");
    expect(migration).toContain("create_ready");
  });
});
