import { describe, expect, it } from "vitest";
import { validateSettlement } from "@/lib/paymentAllocation";

const cash = (amount: number, available = 1000) => ({
  id: "Cash till",
  amount,
  available,
});

describe("supplier receipt payment allocations", () => {
  it("accepts exact channel settlement", () => {
    expect(validateSettlement("channels", 100, [cash(100)])).toMatchObject({
      ok: true,
      allocatedTotal: 100,
      creditAmount: 0,
    });
  });

  it("does not silently alter an amount over the available balance", () => {
    const result = validateSettlement("channels", 100, [cash(100, 50)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Cash till");
    expect(result.allocatedTotal).toBe(100);
  });

  it("reports an incomplete channel allocation clearly", () => {
    const result = validateSettlement("channels", 100, [cash(40)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("not equal");
    expect(result.allocatedTotal).toBe(40);
  });

  it("allows mixed allocation and calculates supplier credit", () => {
    expect(validateSettlement("mixed", 100, [cash(40)]))
      .toMatchObject({ ok: true, allocatedTotal: 40, creditAmount: 60 });
  });

  it("rejects mixed allocations above the receipt value", () => {
    const result = validateSettlement("mixed", 100, [cash(120)]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("exceed");
  });

  it("ignores stale channel amounts in credit mode", () => {
    expect(validateSettlement("credit", 100, [cash(80)]))
      .toMatchObject({ ok: true, allocatedTotal: 0, creditAmount: 100 });
  });
});
