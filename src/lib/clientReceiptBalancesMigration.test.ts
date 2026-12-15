import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000009_client_receipt_channel_balances.sql",
  ),
  "utf8",
);

describe("client receipt channel balances migration", () => {
  it("counts cash client receipts in the cash branch, cancelled excluded", () => {
    expect(sql).toContain("from public.client_invoice_payments cip");
    expect(sql).toContain("not coalesce(cip.cancelled, false)");
    expect(sql).toContain(
      "lower(btrim(coalesce(cip.payment_method, ''))) = 'cash'",
    );
  });

  it("counts card/transfer client receipts in the bank branch", () => {
    expect(sql).toContain(
      "lower(btrim(coalesce(cip.payment_method, ''))) in ('card', 'transfer', 'bank')",
    );
  });

  it("keeps the signed channel-entries tail that debits supplier payments", () => {
    expect(sql).toContain("from public.payment_channel_entries e");
    expect(sql).toContain("where e.channel_id = c.id");
  });
});
