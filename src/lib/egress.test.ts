import { afterEach, describe, expect, it } from "vitest";
import {
  POLL,
  createEgressMeter,
  formatBytes,
  installEgressMeter,
} from "@/lib/egress";

describe("egress policy", () => {
  it("orders cadences from live to off", () => {
    expect(POLL.live).toBeLessThan(POLL.normal);
    expect(POLL.normal).toBeLessThan(POLL.catalog);
    expect(POLL.off).toBe(false);
  });
});

describe("egress meter", () => {
  it("groups by path, sums bytes and calls, and sorts largest first", () => {
    const meter = createEgressMeter();
    meter.record("https://x.supabase.co/rest/v1/sales?select=*", 1000);
    meter.record("https://x.supabase.co/rest/v1/sales?select=id", 500);
    meter.record("https://x.supabase.co/rest/v1/items", 2000);
    expect(meter.summary()).toEqual([
      { path: "/rest/v1/items", bytes: 2000, calls: 1 },
      { path: "/rest/v1/sales", bytes: 1500, calls: 2 },
    ]);
    expect(meter.totalBytes()).toBe(3500);
  });

  it("ignores empty or invalid sizes", () => {
    const meter = createEgressMeter();
    meter.record("https://x/rest/v1/a", 0);
    meter.record("https://x/rest/v1/a", Number.NaN);
    meter.record("https://x/rest/v1/a", -5);
    expect(meter.summary()).toEqual([]);
  });

  it("resets", () => {
    const meter = createEgressMeter();
    meter.record("https://x/rest/v1/a", 10);
    meter.reset();
    expect(meter.summary()).toEqual([]);
    expect(meter.totalBytes()).toBe(0);
  });

  it("formats sizes", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3 * 1024 * 1024)).toBe("3.00 MB");
  });
});

describe("installEgressMeter", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("measures only matching responses and never changes the result", async () => {
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      return {
        url,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-type" ? "application/json" : null,
        },
        clone: () => ({ text: async () => '{"ok":true}' }),
      } as unknown as Response;
    }) as typeof fetch;

    const meter = installEgressMeter({
      fetchImpl: fakeFetch,
      match: (url) => url.includes("supabase"),
    });

    const a = await fetch("https://x.supabase.co/rest/v1/sales");
    const b = await fetch("https://cdn.example.com/app.js");
    expect(await a.clone().text()).toBe('{"ok":true}');
    expect(b).toBeTruthy();

    expect(meter.summary()).toEqual([
      { path: "/rest/v1/sales", bytes: 11, calls: 1 },
    ]);
  });

  it("never throws when a response cannot be measured", async () => {
    const fakeFetch = (async () =>
      ({
        headers: {
          get: () => {
            throw new Error("boom");
          },
        },
      }) as unknown as Response) as typeof fetch;

    installEgressMeter({ fetchImpl: fakeFetch });
    await expect(fetch("https://x.supabase.co/rest")).resolves.toBeTruthy();
  });
});
