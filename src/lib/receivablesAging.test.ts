import { describe, expect, it } from "vitest";
import { agingTotals, bucketFor } from "./receivablesAging";

const today = "2026-12-10";

describe("bucketFor", () => {
  it("treats a missing or future due date as current", () => {
    expect(bucketFor(null, today)).toBe("current");
    expect(bucketFor("2026-12-10", today)).toBe("current");
    expect(bucketFor("2027-01-01", today)).toBe("current");
  });

  it("bands overdue days at 30/60/90", () => {
    expect(bucketFor("2026-12-09", today)).toBe("d1_30");
    expect(bucketFor("2026-11-10", today)).toBe("d1_30"); // exactly 30
    expect(bucketFor("2026-11-09", today)).toBe("d31_60");
    expect(bucketFor("2026-10-11", today)).toBe("d31_60"); // exactly 60
    expect(bucketFor("2026-10-09", today)).toBe("d61_90");
    expect(bucketFor("2026-09-11", today)).toBe("d61_90");
    expect(bucketFor("2026-09-10", today)).toBe("d90plus");
    expect(bucketFor("2025-01-01", today)).toBe("d90plus");
  });
});

describe("agingTotals", () => {
  it("sums each bucket and skips settled documents", () => {
    const t = agingTotals(
      [
        { amountDue: 100, dueDate: "2027-01-01" },
        { amountDue: 50, dueDate: "2026-12-01" },
        { amountDue: 25, dueDate: "2026-10-01" },
        { amountDue: 10, dueDate: "2026-08-01" },
        { amountDue: 5, dueDate: null },
        { amountDue: 0, dueDate: "2026-01-01" },
        { amountDue: -20, dueDate: "2026-01-01" },
      ],
      today,
    );
    expect(t).toEqual({
      current: 105,
      d1_30: 50,
      d31_60: 0,
      d61_90: 25,
      d90plus: 10,
      total: 190,
    });
  });

  it("rounds to cents", () => {
    const t = agingTotals([{ amountDue: 0.1 }, { amountDue: 0.2 }], today);
    expect(t.current).toBe(0.3);
    expect(t.total).toBe(0.3);
  });
});
