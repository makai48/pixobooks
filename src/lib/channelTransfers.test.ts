import { describe, expect, it } from "vitest";
import {
  paymentChannelLabel,
  sortPaymentChannels,
  validateChannelTransfer,
} from "./paymentChannels";
import { buildCashLedger } from "./cashLedger";
import type { PaymentChannel } from "@/types";

const channel = (
  code: string,
  name: string,
  kind: PaymentChannel["kind"],
): PaymentChannel => ({
  id: `id-${code}`,
  code,
  name,
  kind,
  openingBalance: 0,
  active: true,
});

describe("validateChannelTransfer", () => {
  it("accepts a clean transfer and computes the net received", () => {
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 500, fee: 15 }),
    ).toEqual({ ok: true, received: 485 });
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 500 }),
    ).toEqual({ ok: true, received: 500 });
  });

  it("rejects missing or identical channels", () => {
    expect(validateChannelTransfer({ amount: 10 }).ok).toBe(false);
    expect(
      validateChannelTransfer({ fromId: "a", toId: "a", amount: 10 }).ok,
    ).toBe(false);
  });

  it("rejects non-positive amounts and charges at or above the amount", () => {
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 0 }).ok,
    ).toBe(false);
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: -5 }).ok,
    ).toBe(false);
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 100, fee: -1 }).ok,
    ).toBe(false);
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 100, fee: 100 }).ok,
    ).toBe(false);
    expect(
      validateChannelTransfer({ fromId: "a", toId: "b", amount: 100, fee: 101 }).ok,
    ).toBe(false);
  });

  it("judges funds only when the balance is known", () => {
    expect(
      validateChannelTransfer({
        fromId: "a",
        toId: "b",
        amount: 500,
        fromBalance: 400,
      }).ok,
    ).toBe(false);
    expect(
      validateChannelTransfer({
        fromId: "a",
        toId: "b",
        amount: 500,
        fromBalance: null,
      }).ok,
    ).toBe(true);
  });
});

describe("channel ordering and labels", () => {
  it("orders cash, bank, then canonical mobile providers", () => {
    const sorted = sortPaymentChannels([
      channel("airtel_money", "Airtel Money", "mobile_money"),
      channel("mtn_momo", "MTN Mobile Money", "mobile_money"),
      channel("bank", "Bank Account", "bank"),
      channel("mobile_money", "Mobile Money", "mobile_money"),
      channel("cash", "Cash / Till", "cash"),
    ]);
    expect(sorted.map((c) => c.code)).toEqual([
      "cash",
      "bank",
      "mobile_money",
      "mtn_momo",
      "airtel_money",
    ]);
  });

  it("labels mobile channels canonically and others by name", () => {
    expect(
      paymentChannelLabel({ kind: "mobile_money", code: "mobile_money", name: "Mobile Money" }),
    ).toBe("MTN MOMO");
    expect(paymentChannelLabel({ kind: "bank", code: "bank", name: "Bank Account" })).toBe(
      "Bank Account",
    );
  });
});

describe("cashLedger channel transfer legs", () => {
  it("counts cash out gross and cash in net of charges", () => {
    const ledger = buildCashLedger({
      channelTransfers: [
        { kind: "out", amount: 1000, created_at: "2026-10-29T10:00:00Z" },
        { kind: "in", amount: 485, created_at: "2026-10-29T11:00:00Z" },
      ],
    });
    expect(ledger.day("2026-10-29").cashExpenses).toBe(1000);
    expect(ledger.day("2026-10-29").cashSales).toBe(485);
    expect(ledger.day("2026-10-29").net).toBe(-515);
  });
});
