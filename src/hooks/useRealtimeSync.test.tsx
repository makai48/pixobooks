// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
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
    vi.clearAllMocks();
  });

  it("opens one channel for the business and subscribes", () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    expect(supabase.channel).toHaveBeenCalledTimes(1);
    expect(supabase.channel).toHaveBeenCalledWith("sync:biz-1");
    expect(channel.subscribe).toHaveBeenCalledTimes(1);
    expect(channel.on.mock.calls.map((c) => (c[1] as { table: string }).table)).toEqual([
      "sales",
      "held_tickets",
      "items",
      "notifications",
    ]);
  });

  it("prepends an inserted sale instead of refetching the feed", () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({ eventType: "INSERT", new: row("b"), old: {} });
    });
    const list = qc.getQueryData<Sale[]>([...salesKey]);
    expect(list?.map((s) => s.id)).toEqual(["b", "a"]);
  });

  it("patches a voided sale in place", () => {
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
    const list = qc.getQueryData<Sale[]>([...salesKey]);
    expect(list).toHaveLength(1);
    expect(list?.[0].voidedAt).toBe("2026-12-02T00:00:00Z");
  });

  it("removes a deleted sale", () => {
    render(
      <QueryClientProvider client={qc}>
        <Probe />
      </QueryClientProvider>
    );
    act(() => {
      handlerFor("sales")({ eventType: "DELETE", new: {}, old: { id: "a" } });
    });
    expect(qc.getQueryData<Sale[]>([...salesKey])).toEqual([]);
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
