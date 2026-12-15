import { describe, expect, it } from "vitest";
import { allocateAcrossChannels, validateSettlement } from "@/lib/paymentAllocation";

const channel = (id: string, amount: number, available = 1000) => ({
  id,
  label: id,
  amount,
  available,
});

describe("supplier receipt payment allocations", () => {
  it("accepts allocations that exactly settle the receipt", () => {
    expect(validateSettlement(100, [channel("Cash / Till", 100)])).toMatchObject({
      ok: true,
      allocatedTotal: 100,
      creditAmount: 0,
    });
  });

  it("accepts a split across channels", () => {
    expect(
      validateSettlement(100, [
        channel("Cash / Till", 40, 40),
        channel("Bank Account", 60, 60),
      ]),
    ).toMatchObject({ ok: true, allocatedTotal: 100, creditAmount: 0 });
  });

  it("allows a partial cash payment and leaves the remainder as credit", () => {
    expect(validateSettlement(100, [channel("Cash / Till", 40)]))
      .toMatchObject({ ok: true, allocatedTotal: 40, creditAmount: 60 });
  });

  it("reports the exact over-available constraint without altering input", () => {
    const result = validateSettlement(100, [channel("Cash / Till", 100, 50)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Cash / Till");
    expect(result.error).toContain("entered 100.00");
    expect(result.error).toContain("available 50.00");
    expect(result.allocatedTotal).toBe(100);
  });

  it("rejects allocations above the receipt value", () => {
    const result = validateSettlement(100, [channel("Cash / Till", 120)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("exceed");
  });

  it("rejects receiving with no payment channel amount", () => {
    const result = validateSettlement(100, [channel("Cash / Till", 0)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("payment channel");
  });

  it("does not judge a hidden balance client-side (server decides)", () => {
    const result = validateSettlement(100, [
      { id: "cash", label: "Cash / Till", amount: 100, available: null },
    ]);
    expect(result.ok).toBe(true);
  });

  it("never splits into a hidden balance", () => {
    const result = allocateAcrossChannels(100, [
      { id: "cash", label: "Cash / Till", amount: 0, available: null },
      channel("bank", 0, 80),
    ]);
    expect(result.allocations).toEqual({ cash: 0, bank: 80 });
    expect(result.unallocated).toBeCloseTo(20, 8);
  });
});

describe("allocateAcrossChannels", () => {
  it("splits a receipt across available channel balances", () => {
    const result = allocateAcrossChannels(100, [
      channel("cash", 0, 40),
      channel("bank", 0, 80),
    ]);
    expect(result).toEqual({
      allocations: { cash: 40, bank: 60 },
      unallocated: 0,
    });
  });

  it("reports any amount the selected channels cannot cover", () => {
    const result = allocateAcrossChannels(100, [
      channel("cash", 0, 40),
      channel("bank", 0, 30),
    ]);
    expect(result.allocations).toEqual({ cash: 40, bank: 30 });
    expect(result.unallocated).toBeCloseTo(30, 8);
  });

  it("skips channels with no available balance", () => {
    const result = allocateAcrossChannels(50, [
      channel("cash", 0, 0),
      channel("bank", 0, 80),
    ]);
    expect(result.allocations).toEqual({ cash: 0, bank: 50 });
    expect(result.unallocated).toBe(0);
  });
});
