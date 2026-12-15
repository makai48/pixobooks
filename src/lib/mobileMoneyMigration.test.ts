import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000003_mobile_money_channels.sql",
  ),
  "utf8",
);

describe("mobile money channels migration", () => {
  it("stores phone and MoMo account numbers", () => {
    expect(sql).toContain("phone_number text");
    expect(sql).toContain("momo_number text");
  });

  it("seeds MTN and Airtel as separate channels", () => {
    expect(sql).toContain("'mtn_momo', 'MTN Mobile Money'");
    expect(sql).toContain("'airtel_money', 'Airtel Money'");
  });

  it("attributes receipts and expenses per channel", () => {
    expect(sql).toContain("sp.payment_channel_id = c.id");
    expect(sql).toContain("e.payment_channel_id = c.id");
    expect(sql).toContain("sp.payment_channel_id is null");
  });

  it("pools unattributed legacy mobile money only in the generic channel", () => {
    expect(sql).toContain("c.code = 'mobile_money'");
  });
});
