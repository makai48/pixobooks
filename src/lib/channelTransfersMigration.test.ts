import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const sql = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261215000011_channel_transfers.sql",
  ),
  "utf8",
);

describe("channel transfers migration", () => {
  it("creates the transfer audit table with paired-entry linkage", () => {
    expect(sql).toContain("create table if not exists public.channel_transfers");
    expect(sql).toContain("add column if not exists transfer_id uuid");
    expect(sql).toContain("check (amount > 0)");
    expect(sql).toContain("check (fee >= 0)");
  });

  it("keeps transfer writes RPC-only", () => {
    expect(sql).toContain(
      "revoke insert, update, delete on public.channel_transfers from anon, authenticated",
    );
    expect(sql).toContain(
      "grant execute on function public.transfer_channel_funds(jsonb) to authenticated",
    );
  });

  it("validates permission, channels, amounts and funds server-side", () => {
    expect(sql).toContain("'finance.transfer'");
    expect(sql).toContain("'finance.till'");
    expect(sql).toContain("Source and destination channels must differ");
    expect(sql).toContain("Transaction charges must be less than the transfer amount");
    expect(sql).toContain("Insufficient funds in %");
  });

  it("posts paired signed entries net of charges", () => {
    expect(sql).toContain("v_business, v_from.id, -v_amount");
    expect(sql).toContain("v_business, v_to.id, v_amount - v_fee");
    expect(sql).toContain("operation_id = v_op");
  });
});
