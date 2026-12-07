// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Sale } from "@/types";

const channel = {
  on: vi.fn(),
  subscribe: vi.fn(),
};
channel.on.mockReturnValue(channel);

vi.mock("@/lib/supabase", () => ({
  supabase: {
    channel: vi.fn(() => channel),
    removeChannel: vi.fn(() => Promise.resolve("ok")),
    // The probe only runs while Realtime is not subscribed; in tests it reads
    // nothing.
    from: vi.fn(() => ({
      select: () => ({
        eq: () => ({
          order: () => ({
            limit: async () => ({ data: [], error: null }),
          }),
        }),
      }),
    })),
  },
}));

vi.mock("@/hooks/useBusinesses", () => ({
  useActiveBusiness: () => "biz-1",
}));

const { supabase } = await import("@/lib/supabase");
const { useRealtimeSync } = await import("./useRealtimeSync");

function Probe() {
  useRealtimeSync();
  return null;
}

const sale = (id: string, cashierName = "Sheillah K"): Sale =>
  ({
    id,
    number: id.toUpperCase(),
    createdAt: "2026-12-01T10:00:00Z",
    cashierId: null,
    cashierName,
    customerId: null,
    customerName: null,
    lines: [],
    subtotal: 10,
    lineDiscountTotal: 0,
    orderDiscountPct: 0,
    orderDiscountValue: 0,
    tax: 0,
    total: 10,
    cost: 5,
    profit: 5,
    paymentMethod: "cash",
    paymentStatus: "paid",
    documentType: "receipt",
    amountPaid: 10,
    amountDue: 0,
    dueDate: null,
    loyaltyEarned: 0,
    loyaltyRedeemed: 0,
    branchId: null,
    voidedAt: null,
    voidedBy: null,
    voidedByName: null,
    voidReason: null,
  }) as Sale;

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  number: id.toUpperCase(),
  created_at: "2026-12-01T10:00:00Z",
  cashier_id: null,
  cashier_name: "Sheillah K",
  lines: [],
  subtotal: 10,
  total: 10,
  profit: 5,
  ...extra,
});

const salesKey = ["sales", "biz-1", 500, null] as const;

const handlerFor = (table: string) => {
  const call = channel.on.mock.calls.find(
    (c) => (c[1] as { table?: string })?.table === table
  );
  return call?.[2] as (payload: unknown) => void;
};

describe("useRealtimeSync", () => {
  let qc: QueryClient;

  beforeEach(() => {
    channel.on.mockClear();
    channel.subscribe.mockClear();
    qc = new QueryClient();
    qc.setQueryData([...salesKey], [sale("a", "Sheillah Kukundakwe")]);
  });

  afterEach(() => {
    cleanup();
    channel.subscribe.mockReset();
    vi.clearAllMocks();
  });

  it("opens one channel for the business and subscribes", () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    expect(supabase.channel).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(supabase.channel).mock.calls[0][0])).toMatch(/^sync:biz-1:/);
    expect(channel.subscribe).toHaveBeenCalledTimes(1);
    expect(channel.on.mock.calls.map((c) => (c[1] as { table: string }).table)).toEqual([
      "sales",
      "held_tickets",
      "items",
      "notifications",
    ]);
  });

  it("prepends an inserted sale instead of refetching the feed", async () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({
        eventType: "INSERT",
        new: row("b", { created_at: "2026-12-02T10:00:00Z" }),
        old: {},
      });
    });
    await waitFor(() => {
      const list = qc.getQueryData<Sale[]>([...salesKey]);
      expect(list?.map((s) => s.id)).toEqual(["b", "a"]);
    });
  });

  it("patches a voided sale in place", async () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({
        eventType: "UPDATE",
        new: row("a", { voided_at: "2026-12-02T00:00:00Z" }),
        old: { id: "a" },
      });
    });
    await waitFor(() => {
      const list = qc.getQueryData<Sale[]>([...salesKey]);
      expect(list).toHaveLength(1);
      expect(list?.[0].voidedAt).toBe("2026-12-02T00:00:00Z");
    });
  });

  it("removes a deleted sale", async () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({ eventType: "DELETE", new: {}, old: { id: "a" } });
    });
    await waitFor(() => {
      expect(qc.getQueryData<Sale[]>([...salesKey])).toEqual([]);
    });
  });

  it("survives a malformed payload", () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    expect(() =>
      act(() => {
        handlerFor("sales")({ eventType: "INSERT", new: null, old: null });
      })
    ).not.toThrow();
  });

  it("patches an item update instead of refetching the catalog", () => {
    qc.setQueryData(["items", "biz-1"], [{ id: "i1", name: "Soap", stock: 10 }]);
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("items")({
        eventType: "UPDATE",
        new: { id: "i1", name: "Soap", stock: 7 },
        old: { id: "i1" },
      });
    });
    const items = qc.getQueryData<{ id: string; stock: number }[]>(["items", "biz-1"]);
    expect(items?.[0].stock).toBe(7);
  });

  it("never patches another business's item list", () => {
    qc.setQueryData(["items", "biz-2"], [{ id: "i1", name: "Soap", stock: 10 }]);
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("items")({
        eventType: "UPDATE",
        new: { id: "i1", name: "Soap", stock: 7 },
        old: { id: "i1" },
      });
    });
    const items = qc.getQueryData<{ id: string; stock: number }[]>(["items", "biz-2"]);
    expect(items?.[0].stock).toBe(10);
  });

  it("keeps a new row that is inserted then updated inside one batch", async () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({
        eventType: "INSERT",
        new: row("n", { created_at: "2026-12-03T10:00:00Z" }),
        old: {},
      });
      handlerFor("sales")({
        eventType: "UPDATE",
        new: row("n", {
          created_at: "2026-12-03T10:00:00Z",
          voided_at: "2026-12-03T11:00:00Z",
        }),
        old: { id: "n" },
      });
    });
    await waitFor(() => {
      const found = qc.getQueryData<Sale[]>([...salesKey])?.filter((s) => s.id === "n");
      expect(found).toHaveLength(1);
      expect(found?.[0].voidedAt).toBe("2026-12-03T11:00:00Z");
    });
  });

  it("flushes a pending patch when it unmounts", () => {
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({
        eventType: "INSERT",
        new: row("u", { created_at: "2026-12-04T10:00:00Z" }),
        old: {},
      });
    });
    unmount();
    expect(qc.getQueryData<Sale[]>([...salesKey])?.some((s) => s.id === "u")).toBe(true);
  });

  it("cancels only this business's in-flight sales fetch", async () => {
    const cancel = vi.spyOn(qc, "cancelQueries");
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({
        eventType: "INSERT",
        new: row("v", { created_at: "2026-12-05T10:00:00Z" }),
        old: {},
      });
    });
    await waitFor(() => {
      expect(cancel).toHaveBeenCalledWith({ queryKey: ["sales", "biz-1"] });
    });
    cancel.mockRestore();
  });

  it("stops probing once the socket is subscribed", async () => {
    vi.useFakeTimers();
    try {
      channel.subscribe.mockImplementation((cb?: (s: string) => void) => {
        cb?.("SUBSCRIBED");
      });
      render(
        <QueryClientProvider client={qc}>
          <Probe />
        </QueryClientProvider>
      );
      await act(async () => {
        await Promise.resolve();
      });
      const before = vi.mocked(supabase.from).mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(120_000);
        await Promise.resolve();
      });
      expect(vi.mocked(supabase.from).mock.calls.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not subscribe while the tab is hidden, and resumes when visible", () => {
    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    expect(supabase.channel).not.toHaveBeenCalled();

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(supabase.channel).toHaveBeenCalled();
    delete (document as unknown as { visibilityState?: string }).visibilityState;
  });

  it("closes the channel on unmount", () => {
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    unmount();
    expect(supabase.removeChannel).toHaveBeenCalledTimes(1);
  });
});
