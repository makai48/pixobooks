import { describe, expect, it } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { patchSalesCache } from "@/lib/salesCache";
import type { Sale } from "@/types";

const sale = (id: string, branchId: string | null, createdAt = "2026-12-01T00:00:00Z"): Sale =>
  ({ id, branchId, createdAt }) as Sale;

const ids = (qc: QueryClient, key: unknown[]) =>
  qc.getQueryData<Sale[]>(key)?.map((s) => s.id);

describe("patchSalesCache", () => {
  it("only patches lists whose branch can show the sale", () => {
    const qc = new QueryClient();
    qc.setQueryData(["sales", "biz", 500, null], [sale("all-1", null)]);
    qc.setQueryData(["sales", "biz", 500, "branch-a"], [sale("a-1", "branch-a")]);
    qc.setQueryData(["sales", "biz", 500, "branch-b"], [sale("b-1", "branch-b")]);

    patchSalesCache(
      qc,
      new Map([["x", { row: sale("x", "branch-a", "2026-12-02T00:00:00Z"), event: "INSERT" }]])
    );

    expect(ids(qc, ["sales", "biz", 500, null])).toEqual(["x", "all-1"]);
    expect(ids(qc, ["sales", "biz", 500, "branch-a"])).toEqual(["x", "a-1"]);
    expect(ids(qc, ["sales", "biz", 500, "branch-b"])).toEqual(["b-1"]);
  });

  it("never patches another business's list", () => {
    const qc = new QueryClient();
    qc.setQueryData(["sales", "biz-a", 500, null], [sale("a-1", null)]);
    qc.setQueryData(["sales", "biz-b", 500, null], [sale("b-1", null)]);

    patchSalesCache(
      qc,
      new Map([["x", { row: sale("x", null, "2026-12-02T00:00:00Z"), event: "INSERT" }]]),
      "biz-a"
    );

    expect(ids(qc, ["sales", "biz-a", 500, null])).toEqual(["x", "a-1"]);
    expect(ids(qc, ["sales", "biz-b", 500, null])).toEqual(["b-1"]);
  });

  it("sorts into the query order and respects the limit", () => {
    const qc = new QueryClient();
    const older = { ...sale("old", null), createdAt: "2026-01-01T00:00:00Z" };
    const newer = { ...sale("new", null), createdAt: "2026-12-01T00:00:00Z" };
    qc.setQueryData(["sales", "biz", 2, null], [newer, older]);

    // A backdated sale (import/offline replay) must not jump to the top.
    const backdated = {
      ...sale("old-import", null),
      createdAt: "2025-06-01T00:00:00Z",
    };
    patchSalesCache(
      qc,
      new Map([["old-import", { row: backdated, event: "INSERT" }]]),
      "biz"
    );

    expect(ids(qc, ["sales", "biz", 2, null])).toEqual(["new", "old"]);
  });

  it("reports whether anything changed", () => {
    const qc = new QueryClient();
    qc.setQueryData(["sales", "biz", 500, null], []);
    expect(patchSalesCache(qc, new Map())).toBe(false);
    expect(
      patchSalesCache(
        qc,
        new Map([["x", { row: sale("x", null), event: "INSERT" }]]),
        "biz"
      )
    ).toBe(true);
  });

  it("refills a windowed list after a delete", () => {
    const qc = new QueryClient();
    const key = ["sales", "biz", 2, null];
    qc.setQueryData(key, [
      sale("c", null, "2026-12-03T00:00:00Z"),
      sale("b", null, "2026-12-02T00:00:00Z"),
    ]);

    patchSalesCache(
      qc,
      new Map([
        ["c", { row: sale("c", null, "2026-12-03T00:00:00Z"), event: "DELETE" }],
      ]),
      "biz"
    );

    expect(ids(qc, key)).toEqual(["b"]);
    // The window is short now, so the list is marked for a refetch.
    expect(qc.getQueryState(key)?.isInvalidated).toBe(true);
  });

  it("leaves unrelated caches alone", () => {
    const qc = new QueryClient();
    qc.setQueryData(["items", "biz"], [{ id: "i1" }]);
    patchSalesCache(
      qc,
      new Map([["x", { row: sale("x", null), event: "INSERT" }]])
    );
    expect(qc.getQueryData(["items", "biz"])).toEqual([{ id: "i1" }]);
  });

  it("removes a hard delete from a branch-filtered list", () => {
    const qc = new QueryClient();
    const key = ["sales", "biz", 500, "branch-a"];
    qc.setQueryData(key, [sale("d", "branch-a")]);

    // A delete payload only carries the primary key.
    patchSalesCache(
      qc,
      new Map([["d", { row: { id: "d" } as Sale, event: "DELETE" }]]),
      "biz"
    );

    expect(ids(qc, key)).toEqual([]);
  });

  it("invalidates both lists when a sale changes branch", () => {
    const qc = new QueryClient();
    const keyA = ["sales", "biz", 500, "branch-a"];
    const keyB = ["sales", "biz", 500, "branch-b"];
    qc.setQueryData(keyA, [sale("m", "branch-a")]);
    qc.setQueryData(keyB, []);

    patchSalesCache(
      qc,
      new Map([
        ["m", { row: sale("m", "branch-b", "2026-12-02T00:00:00Z"), event: "UPDATE" }],
      ]),
      "biz"
    );

    expect(qc.getQueryState(keyA)?.isInvalidated).toBe(true);
    expect(qc.getQueryState(keyB)?.isInvalidated).toBe(true);
  });
});
