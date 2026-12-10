import { describe, expect, it } from "vitest";
import {
  persistedKey,
  isFresh,
  encodeSnapshot,
  decodeSnapshot,
  saveQuerySnapshot,
  loadQuerySnapshot,
  seedQueryClient,
  clearPersistedSnapshots,
  persistQueryCache,
} from "@/lib/queryPersist";
import { QueryClient } from "@tanstack/react-query";

function memStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => (m.has(k) ? m.get(k)! : null),
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    key: (i: number) => [...m.keys()][i] ?? null,
    get length() {
      return m.size;
    },
  };
}

describe("queryPersist", () => {
  it("only whitelists safe cache keys", () => {
    expect(persistedKey(["shop_settings"])).toContain("shop_settings");
    expect(persistedKey(["items"])).toContain("items");
    // Transactional feeds are persisted too (instant first paint).
    expect(persistedKey(["sales", 500, null])).toContain("sales");
    expect(persistedKey(["expenses", "biz", null])).toContain("expenses");
    // Balancing + stock first paint.
    expect(persistedKey(["stock_adjustments", "biz", "2026-10-01", "2026-10-31", undefined])).toContain("stock_adjustments");
    expect(persistedKey(["bank_deposits", "biz", "2026-10-30", "2026-10-30"])).toContain("bank_deposits");
    expect(persistedKey(["live_opening_balance", "biz", "2026-10-30"])).toContain("live_opening_balance");
    // Unknown / unsafe keys are rejected.
    expect(persistedKey(["audit_logs", "biz", 500])).toBeNull();
    expect(persistedKey([])).toBeNull();
  });

  it("round-trips snapshots and respects TTL", () => {
    const s = memStorage();
    saveQuerySnapshot(["items"], [{ id: "a" }], s);
    expect(loadQuerySnapshot(["items"], s)).toEqual([{ id: "a" }]);
    // stale
    const old = encodeSnapshot([{ id: "a" }], Date.now() - 8 * 24 * 60 * 60 * 1000);
    expect(decodeSnapshot(old)).toBeNull();
    expect(isFresh(Date.now())).toBe(true);
  });

  it("seeds a QueryClient from storage", () => {
    const s = memStorage();
    saveQuerySnapshot(["branches"], [{ id: "b1" }], s);
    const qc = new QueryClient();
    const n = seedQueryClient(qc, s);
    expect(n).toBe(1);
    expect(qc.getQueryData(["branches"])).toEqual([{ id: "b1" }]);
  });

  it("drops a stale snapshot when the new one cannot be encoded", () => {
    const s = memStorage();
    const key = ["sales", "biz", 0, null];
    saveQuerySnapshot(key, [{ id: "a" }], s);
    expect(s.getItem(persistedKey(key)!)).not.toBeNull();

    // Larger than the 1.5 MB per-snapshot ceiling.
    saveQuerySnapshot(key, [{ id: "b", blob: "x".repeat(1_600_000) }], s);
    expect(s.getItem(persistedKey(key)!)).toBeNull();
  });

  it("ignores a snapshot from another version", () => {
    const raw = JSON.stringify({ v: 999, savedAt: Date.now(), data: { id: "a" } });
    expect(decodeSnapshot(raw)).toBeNull();
  });

  it("never persists undefined data", () => {
    const s = memStorage();
    saveQuerySnapshot(["items"], undefined, s);
    expect(s.length).toBe(0);
  });

  it("clears only this app's snapshots", () => {
    const s = memStorage();
    saveQuerySnapshot(["items"], [{ id: "a" }], s);
    saveQuerySnapshot(["branches"], [{ id: "b" }], s);
    s.setItem("unrelated", "keep");
    expect(clearPersistedSnapshots(s)).toBe(2);
    expect(s.length).toBe(1);
    expect(s.getItem("unrelated")).toBe("keep");
  });

  it("persists only successful updates with data", async () => {
    const s = memStorage();
    const original = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { localStorage: s };
    // Writes are coalesced onto an idle callback (or a 0 ms timer), so the
    // contract is "eventually persisted", never "persisted synchronously".
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const qc = new QueryClient();
      const stop = persistQueryCache(qc);

      qc.setQueryData(["items"], [{ id: "a" }]);
      await settle();
      expect(loadQuerySnapshot(["items"], s)).toEqual([{ id: "a" }]);

      // An error update that still carries data must not be persisted.
      const failed = qc.getQueryCache().build(qc, { queryKey: ["customers"] });
      failed.setState({
        status: "error",
        error: new Error("boom"),
        data: [{ id: "x" }],
      });
      await settle();
      expect(loadQuerySnapshot(["customers"], s)).toBeNull();

      stop();
    } finally {
      (globalThis as { window?: unknown }).window = original;
    }
  });
});
