import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000004_supplier_credit_settlement.sql",
  ),
  "utf8",
);

describe("supplier settlement migration contracts", () => {
  it("uses atomic settlement writers and closes the old receive path", () => {
    expect(migration).toContain("create or replace function public.receive_purchase_order_settled");
    expect(migration).toContain("create or replace function public.settle_supplier_payment");
    expect(migration).toContain("create or replace function public.record_supplier_credit_note");
    expect(migration).toContain("Purchase receiving must include a settlement");
    expect(migration).toContain("perform set_config('app.receive_settled_rpc', 'on', true)");
  });

  it("protects the payment-channel and allocation boundaries", () => {
    expect(migration).toContain("revoke execute on function public.ensure_payment_channels(uuid)");
    expect(migration).toContain("Each payment channel can appear once");
    expect(migration).toContain("Payment must be allocated to supplier purchases");
    expect(migration).toContain("Supplier does not belong to this business");
    expect(migration).toContain("Insufficient funds");
    expect(migration).toContain("supplier_payment_allocations");
    expect(migration).toContain("max(e.supplier_id::text)::uuid");
    expect(migration).not.toContain("max(e.supplier_id) as supplier_id");
    expect(migration).toContain(
      "create or replace function public.payment_channel_balances",
    );
    expect(migration).toContain("operation_id = v_op || ':purchase'");
    expect(migration).toContain("from public.sale_payments sp");
    expect(migration).toContain("from public.bank_deposits d");
    expect(migration).toContain("from public.expenses e");
  });

  it("does not contain JavaScript-style conditional syntax in PL/pgSQL", () => {
    expect(migration).not.toMatch(/\bv_[a-z_]+\s+and\s+[^;]+\?/i);
  });
});
