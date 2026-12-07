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

  it("counts a zero-byte response as a call, and ignores invalid sizes", () => {
    const meter = createEgressMeter();
    meter.record("https://x/rest/v1/a", 0);
    meter.record("https://x/rest/v1/a", Number.NaN);
    meter.record("https://x/rest/v1/a", -5);
    expect(meter.summary()).toEqual([{ path: "/rest/v1/a", bytes: 0, calls: 1 }]);
  });

  it("hands out copies, so a caller cannot corrupt the meter", () => {
    const meter = createEgressMeter();
    meter.record("https://x/rest/v1/a", 10);
    const first = meter.summary()[0];
    first.bytes = 999;
    expect(meter.summary()[0].bytes).toBe(10);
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
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-type" ? "application/json" : null,
        },
        clone: () => ({
          arrayBuffer: async () => new TextEncoder().encode('{"ok":true}').buffer,
        }),
      } as unknown as Response;
    }) as typeof fetch;

    const meter = installEgressMeter({
      fetchImpl: fakeFetch,
      match: (url) => url.includes("supabase"),
    });

    const a = await fetch("https://x.supabase.co/rest/v1/sales");
    const b = await fetch("https://cdn.example.com/app.js");
    expect(await a.clone().arrayBuffer()).toBeTruthy();
    expect(b).toBeTruthy();

    // The body is measured in the background; the caller is not delayed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(meter.summary()).toEqual([
      { path: "/rest/v1/sales", bytes: 11, calls: 1 },
    ]);
  });

  it("books content-length immediately without reading the body", async () => {
    let cloned = false;
    const fakeFetch = (async () =>
      ({
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-length"
              ? "2048"
              : name.toLowerCase() === "content-type"
                ? "application/json"
                : null,
        },
        clone: () => {
          cloned = true;
          return { arrayBuffer: async () => new ArrayBuffer(0) };
        },
      }) as unknown as Response) as typeof fetch;

    const meter = installEgressMeter({ fetchImpl: fakeFetch });
    await fetch("https://x.supabase.co/rest/v1/items");
    expect(cloned).toBe(false);
    expect(meter.summary()).toEqual([
      { path: "/rest/v1/items", bytes: 2048, calls: 1 },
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

  it("does not read a streaming body and does not book a HEAD", async () => {
    let cloned = false;
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("storage")) {
        return {
          status: 200,
          headers: {
            get: (name: string) =>
              name.toLowerCase() === "content-type" ? "application/json" : "5000",
          },
        } as unknown as Response;
      }
      return {
        status: 200,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === "content-type" ? "text/event-stream" : null,
        },
        clone: () => {
          cloned = true;
          return { text: async () => "x" };
        },
      } as unknown as Response;
    }) as typeof fetch;

    const meter = installEgressMeter({ fetchImpl: fakeFetch });
    await fetch("https://x.supabase.co/realtime/v1/websocket");
    expect(cloned).toBe(false);
    await fetch("https://x.supabase.co/storage/v1/object/a", { method: "HEAD" });
    expect(meter.summary()).toEqual([]);
  });

  it("installs once - a second call returns the same meter", () => {
    const fakeFetch = (async () => ({ headers: { get: () => null } }) as unknown as Response) as typeof fetch;
    const first = installEgressMeter({ fetchImpl: fakeFetch });
    const second = installEgressMeter({ fetchImpl: fakeFetch });
    expect(second).toBe(first);
  });
});
