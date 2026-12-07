import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyRowDelta,
  debounce,
  isSalesQueryKey,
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
});
