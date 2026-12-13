import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRowBatch,
  applyRowDelta,
  changesForBranch,
  debounce,
  isSalesQueryKey,
  mergePendingEvent,
  probeDecision,
  type PendingRow,
} from "@/lib/realtimeSync";

const row = (id: string, extra: Record<string, unknown> = {}) => ({ id, ...extra });

describe("applyRowDelta", () => {
  it("prepends a new row", () => {
    const list = [row("b"), row("a")];
    expect(applyRowDelta(list, row("c"), "INSERT")?.map((r) => r.id)).toEqual([
      "c",
      "b",
      "a",
    ]);
  });

  it("replaces an existing row instead of duplicating it", () => {
    const list = [row("b", { total: 1 }), row("a")];
    const next = applyRowDelta(list, row("b", { total: 2 }), "INSERT");
    expect(next).toHaveLength(2);
    expect(next?.[0]).toEqual({ id: "b", total: 2 });
  });

  it("replaces on update and keeps position", () => {
    const list = [row("b"), row("a")];
    const next = applyRowDelta(list, row("a", { voided: true }), "UPDATE");
    expect(next?.map((r) => r.id)).toEqual(["b", "a"]);
    expect(next?.[1]).toEqual({ id: "a", voided: true });
  });

  it("does not resurrect a row outside the cached window", () => {
    const list = [row("a")];
    expect(applyRowDelta(list, row("z"), "UPDATE")).toBe(list);
  });

  it("removes on delete, and is a no-op when absent", () => {
    const list = [row("a"), row("b")];
    expect(applyRowDelta(list, row("a"), "DELETE")?.map((r) => r.id)).toEqual(["b"]);
    const same = applyRowDelta(list, row("z"), "DELETE");
    expect(same).toBe(list);
  });

  it("returns the same reference when nothing changed", () => {
    const existing = row("a");
    const list = [existing];
    expect(applyRowDelta(list, existing, "UPDATE")).toBe(list);
  });

  it("keeps the reference when a REST row and a realtime row agree by value", () => {
    const list = [row("a", { total: 100 })];
    expect(applyRowDelta(list, row("a", { total: 100 }), "UPDATE")).toBe(list);
    expect(applyRowDelta(list, row("a", { total: 101 }), "UPDATE")).not.toBe(list);
    const wider = { ...row("a", { total: 101 }), extra: 1 };
    expect(applyRowDelta(list, wider, "UPDATE")).not.toBe(list);
  });

  it("leaves an undefined list alone", () => {
    expect(applyRowDelta(undefined, row("a"), "INSERT")).toBeUndefined();
  });
});

describe("isSalesQueryKey", () => {
  it("matches the sales feed keys only", () => {
    expect(isSalesQueryKey(["sales", "biz", 500, null])).toBe(true);
    expect(isSalesQueryKey(["sales", "biz", 5000, "branch"])).toBe(true);
    expect(isSalesQueryKey(["sale_payments", "s1"])).toBe(false);
    expect(isSalesQueryKey(["items", "biz"])).toBe(false);
    expect(isSalesQueryKey(["sales"])).toBe(false);
    expect(isSalesQueryKey([])).toBe(false);
  });
});

describe("applyRowBatch", () => {
  type R = { id: string; v?: number };

  it("applies inserts, updates and deletes in one pass", () => {
    const changes = new Map<string, PendingRow<R>>([
      ["a", { row: { id: "a", v: 9 }, event: "UPDATE" }],
      ["b", { row: { id: "b" }, event: "DELETE" }],
      ["c", { row: { id: "c" }, event: "INSERT" }],
      ["d", { row: { id: "d" }, event: "INSERT" }],
    ]);
    const next = applyRowBatch<R>([{ id: "a", v: 1 }, { id: "b", v: 2 }], changes);
    expect(next?.map((r) => r.id)).toEqual(["d", "c", "a"]);
    expect(next?.[2]).toEqual({ id: "a", v: 9 });
  });

  it("returns the same reference when nothing changed", () => {
    const list = [{ id: "a" }];
    expect(
      applyRowBatch(list, new Map([["a", { row: list[0], event: "UPDATE" }]]))
    ).toBe(list);
    expect(applyRowBatch(list, new Map())).toBe(list);
  });

  it("does not resurrect an update outside the window", () => {
    const list = [{ id: "a" }];
    expect(
      applyRowBatch(list, new Map([["z", { row: { id: "z" }, event: "UPDATE" }]]))
    ).toBe(list);
  });

  it("leaves an undefined list alone", () => {
    expect(
      applyRowBatch(undefined, new Map([["a", { row: { id: "a" }, event: "INSERT" }]]))
    ).toBeUndefined();
  });

  it("applies a change to every copy of a duplicate id", () => {
    const list = [{ id: "a", v: 1 }, { id: "a", v: 2 }, { id: "b" }];
    expect(
      applyRowBatch(list, new Map([["a", { row: { id: "a", v: 9 }, event: "UPDATE" }]]))
    ).toEqual([{ id: "a", v: 9 }, { id: "a", v: 9 }, { id: "b" }]);
    expect(
      applyRowBatch(list, new Map([["a", { row: { id: "a" }, event: "DELETE" }]]))
    ).toEqual([{ id: "b" }]);
  });
});

describe("changesForBranch", () => {
  type R = { id: string; branchId?: string | null };
  const changes = new Map<string, PendingRow<R>>([
    ["a", { row: { id: "a", branchId: "branch-a" }, event: "INSERT" }],
    ["b", { row: { id: "b", branchId: "branch-b" }, event: "INSERT" }],
    ["c", { row: { id: "c", branchId: null }, event: "INSERT" }],
  ]);

  it("drops rows a branch-filtered list cannot show", () => {
    expect([...changesForBranch(changes, "branch-a").keys()]).toEqual(["a"]);
  });

  it("matches the server's exact branch filter", () => {
    // The list query is `.eq("branch_id", branchId)`, so a branchless row is
    // not in it - and must not be merged in either.
    expect([...changesForBranch(changes, "branch-b").keys()]).toEqual(["b"]);
  });

  it("returns the same map for an unfiltered list", () => {
    expect(changesForBranch(changes, null)).toBe(changes);
    expect(changesForBranch(changes, undefined)).toBe(changes);
  });

  it("lets a delete reach every list (it only carries the id)", () => {
    const deletes = new Map<string, PendingRow<R>>([
      ["d", { row: { id: "d" }, event: "DELETE" }],
    ]);
    expect([...changesForBranch(deletes, "branch-a").keys()]).toEqual(["d"]);
  });
});

describe("mergePendingEvent", () => {
  type R = { id: string; v?: number };

  it("keeps a new row as INSERT when an UPDATE follows", () => {
    const merged = mergePendingEvent<R>(
      { row: { id: "a", v: 1 }, event: "INSERT" },
      { row: { id: "a", v: 2 }, event: "UPDATE" }
    );
    expect(merged).toEqual({ row: { id: "a", v: 2 }, event: "INSERT" });
  });

  it("lets a later DELETE win", () => {
    const merged = mergePendingEvent<R>(
      { row: { id: "a" }, event: "INSERT" },
      { row: { id: "a" }, event: "DELETE" }
    );
    expect(merged.event).toBe("DELETE");
  });

  it("takes the first event as-is", () => {
    const next = { row: { id: "a" }, event: "UPDATE" as const };
    expect(mergePendingEvent<R>(undefined, next)).toBe(next);
  });
});

describe("probeDecision", () => {
  it("records a baseline on the first probe, without refreshing", () => {
    const d = probeDecision({ businessId: null, at: null }, "biz", "t1");
    expect(d.action).toBe("baseline");
    expect(d.next).toEqual({ businessId: "biz", at: "t1" });
  });

  it("re-baselines when the business changes", () => {
    const d = probeDecision({ businessId: "a", at: "t1" }, "b", "t9");
    expect(d.action).toBe("baseline");
    expect(d.next).toEqual({ businessId: "b", at: "t9" });
  });

  it("refreshes only when the newest row changed", () => {
    const changed = probeDecision({ businessId: "b", at: "t1" }, "b", "t2");
    expect(changed.action).toBe("refresh");
    expect(changed.next.at).toBe("t2");

    const same = probeDecision({ businessId: "b", at: "t2" }, "b", "t2");
    expect(same.action).toBe("idle");
  });

  it("never refreshes forever on an empty feed", () => {
    const first = probeDecision({ businessId: "b", at: "t1" }, "b", null);
    expect(first.action).toBe("refresh");
    expect(first.next.at).toBe("");
    const second = probeDecision(first.next, "b", null);
    expect(second.action).toBe("idle");
  });

  it("detects the first sale after an empty baseline", () => {
    const base = probeDecision({ businessId: null, at: null }, "b", null);
    expect(base.action).toBe("baseline");
    expect(base.next.at).toBe("");
    const first = probeDecision(base.next, "b", "t1");
    expect(first.action).toBe("refresh");
  });
});

describe("debounce", () => {
  afterEach(() => vi.useRealTimers());

  it("collapses a burst into one call with the last args", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 1000);
    d(1);
    d(2);
    d(3);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(999);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(fn).toHaveBeenCalledWith(3);
  });

  it("cancel drops the pending call", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 500);
    d();
    d.cancel();
    vi.advanceTimersByTime(1000);
    expect(fn).not.toHaveBeenCalled();
  });

  it("flush runs the pending call immediately", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 500);
    d("x");
    d.flush();
    expect(fn).toHaveBeenCalledWith("x");
    vi.advanceTimersByTime(1000);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("a max wait prevents starvation by a continuous stream", () => {
    vi.useFakeTimers();
    const fn = vi.fn();
    const d = debounce(fn, 300, 1000);
    for (let i = 0; i < 10; i += 1) {
      d(i);
      vi.advanceTimersByTime(200);
    }
    // One debounce fire at 300 ms and one forced fire at the 1000 ms ceiling,
    // instead of nothing until the stream ends.
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
