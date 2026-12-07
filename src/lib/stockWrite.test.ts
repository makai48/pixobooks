import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The stock-adjustment writer is the single client path for manual
 * adjustments, physical-count uploads and offline replay. It talks to the
 * `adjust_stock` RPC, which must have exactly ONE signature in Postgres —
 * a legacy overload made PostgREST answer PGRST203 and the upload failed on
 * every line. These tests pin the argument contract and the error contract
 * (PostgREST failures must stay readable instead of collapsing to "Failed").
 */

type MockFn = ReturnType<typeof vi.fn<(...args: any[]) => any>>;

const rpc: MockFn = vi.fn();

vi.mock("@/lib/supabase", () => ({
  supabase: { rpc: (...a: unknown[]) => rpc(...a) },
}));

vi.mock("@/lib/tenant", () => ({ currentBusinessId: () => "biz-1" }));

const { executeStockWrite, buildStockWrite } = await import("./stockWrite");
const { toErrorMessage } = await import("./utils");

const row = {
  id: "adj-1",
  item_id: "item-1",
  item_name: "Sugar",
  adjustment_type: "stocktake",
  qty_change: -2,
  old_stock: 12,
  new_stock: 10,
  reason: "Physical count upload",
  adjustment_date: "2026-12-07",
  created_by: "user-1",
  created_by_name: "Amina",
  created_at: "2026-12-07T09:00:00.000Z",
};

beforeEach(() => {
  rpc.mockReset();
  rpc.mockResolvedValue({ data: row, error: null });
});

describe("executeStockWrite", () => {
  it("calls the canonical adjust_stock arguments", async () => {
    await executeStockWrite({
      itemId: "item-1",
      itemName: "Sugar",
      oldStock: 12,
      newStock: 10,
      reason: "Physical count upload",
      adjustmentType: "stocktake",
      adjustmentDate: "2026-12-07",
      actor: { id: "user-1", name: "Amina" },
      operationId: "op-1",
    });

    expect(rpc).toHaveBeenCalledTimes(1);
    const [fn, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(fn).toBe("adjust_stock");
    expect(args).toEqual({
      p_item_id: "item-1",
      p_new_stock: 10,
      p_reason: "Physical count upload",
      p_adjustment_type: "stocktake",
      p_effective_at: "2026-12-07T00:00:00.000Z",
      p_operation_id: "op-1",
      p_actor_id: "user-1",
      p_actor_name: "Amina",
    });
  });

  it("never sends a negative target and clamps junk input", async () => {
    await executeStockWrite({
      itemId: "item-1",
      itemName: "Sugar",
      oldStock: 4,
      newStock: -7,
      operationId: "op-2",
    });
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(args.p_new_stock).toBe(0);
    expect(args.p_adjustment_type).toBe("manual");
  });

  it("maps the returned adjustment row", async () => {
    const out = await executeStockWrite({
      itemId: "item-1",
      itemName: "Sugar",
      oldStock: 12,
      newStock: 10,
      operationId: "op-3",
    });
    expect(out).toMatchObject({
      id: "adj-1",
      itemId: "item-1",
      adjustmentType: "stocktake",
      qtyChange: -2,
      oldStock: 12,
      newStock: 10,
      createdByName: "Amina",
    });
  });

  it("rethrows the PostgREST error object so the UI can show the reason", async () => {
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: "23514",
        message: 'new row for relation "stock_movements" violates check constraint "stock_movements_source_type_check"',
        details: "Failing row contains (...).",
        hint: null,
      },
    });

    let thrown: unknown;
    try {
      await executeStockWrite({
        itemId: "item-1",
        itemName: "Sugar",
        oldStock: 12,
        newStock: 10,
        operationId: "op-4",
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeTruthy();
    // The old UI did `err instanceof Error ? err.message : "Failed"`, which
    // reduced this to the useless string "Failed". The shared helper keeps
    // the constraint name, which is the only way to diagnose a 400.
    const text = toErrorMessage(thrown, "Failed");
    expect(text).toContain("stock_movements_source_type_check");
    expect(text).toContain("code 23514");
  });
});

describe("buildStockWrite", () => {
  it("records the signed delta and the audit row", () => {
    const built = buildStockWrite({
      itemId: "item-1",
      itemName: "Sugar",
      oldStock: 12,
      newStock: 10,
      adjustmentType: "stocktake",
      adjustmentDate: "2026-12-07",
      actor: { id: "user-1", name: "Amina" },
      businessId: "biz-1",
    });
    expect(built.delta).toBe(-2);
    expect(built.row).toMatchObject({
      business_id: "biz-1",
      item_id: "item-1",
      adjustment_type: "stocktake",
      qty_change: -2,
      old_stock: 12,
      new_stock: 10,
      adjustment_date: "2026-12-07",
      created_by: "user-1",
      created_by_name: "Amina",
    });
  });
});
