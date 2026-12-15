import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000005_mobile_money_checkout.sql",
  ),
  "utf8",
);

describe("mobile money checkout migration", () => {
  it("accepts the mobile_money tender at checkout", () => {
    expect(sql).toContain(
      "if v_method not in ('cash', 'card', 'transfer', 'credit', 'partial', 'mobile_money')",
    );
  });

  it("validates the attributed channel server-side", () => {
    expect(sql).toContain("v_channel.kind <> 'mobile_money'");
    expect(sql).toContain("v_method <> 'mobile_money'");
    expect(sql).toContain("business_id is not distinct from v_business");
  });

  it("forces the payment row method and channel from the tender", () => {
    expect(sql).toContain("'payment_method', case when v_method = 'partial'");
    expect(sql).toContain("'payment_channel_id', v_channel_id");
  });

  it("attributes client-invoice payments and counts them in balances", () => {
    expect(sql).toContain("client_invoice_payments");
    expect(sql).toContain("cip.payment_channel_id = c.id");
    expect(sql).toContain("not coalesce(cip.cancelled, false)");
    expect(sql).toContain("'mobile_money'");
  });
});
