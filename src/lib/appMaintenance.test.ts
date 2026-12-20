// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearAppCaches, hardRefreshApp } from "./appMaintenance";
import { POS_DRAFT_STORAGE_KEY } from "./posDraft";

const AUTH_KEY = "sb-abc-auth-token";
const BUSINESS_KEY = "pixobooks:active_business";

function installCacheStub(initial: string[]) {
  const names = new Set(initial);
  const deleted: string[] = [];
  vi.stubGlobal("caches", {
    keys: async () => [...names],
    delete: async (name: string) => {
      names.delete(name);
      deleted.push(name);
      return true;
    },
  });
  return deleted;
}

/** In-memory Storage: this Node/jsdom combo runs without a real web storage. */
function memoryStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    clear: () => data.clear(),
    getItem: (k: string) => (data.has(k) ? data.get(k)! : null),
    key: (i: number) => [...data.keys()][i] ?? null,
    removeItem: (k: string) => {
      data.delete(k);
    },
    setItem: (k: string, v: string) => {
      data.set(k, String(v));
    },
  } as Storage;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  vi.stubGlobal("sessionStorage", memoryStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("clearAppCaches", () => {
  it("clears rebuildable caches but keeps sign-in, business and queue", async () => {
    const deleted = installCacheStub(["pixobooks-shell-v65", "pixobooks-shell-v60"]);
    localStorage.setItem(AUTH_KEY, "session-token");
    localStorage.setItem(BUSINESS_KEY, "biz-1");
    localStorage.setItem("pixobooks:qcache:[\"items\"]", "{}");
    localStorage.setItem(POS_DRAFT_STORAGE_KEY, "{}");
    sessionStorage.setItem("pixobooks:resume", "ticket-1");

    const report = await clearAppCaches();

    expect(deleted.sort()).toEqual(["pixobooks-shell-v60", "pixobooks-shell-v65"]);
    expect(report.cacheBuckets).toBe(2);
    expect(report.snapshots).toBe(1);
    expect(report.localKeys).toBe(2);
    expect(localStorage.getItem("pixobooks:qcache:[\"items\"]")).toBeNull();
    expect(localStorage.getItem(POS_DRAFT_STORAGE_KEY)).toBeNull();
    expect(sessionStorage.getItem("pixobooks:resume")).toBeNull();
    // Identity and workspace selection survive.
    expect(localStorage.getItem(AUTH_KEY)).toBe("session-token");
    expect(localStorage.getItem(BUSINESS_KEY)).toBe("biz-1");
  });

  it("reports zero when there is nothing to clear", async () => {
    installCacheStub([]);
    expect(await clearAppCaches()).toEqual({
      cacheBuckets: 0,
      snapshots: 0,
      localKeys: 0,
    });
  });

  it("still clears storage when the Cache API is unavailable", async () => {
    vi.stubGlobal("caches", undefined);
    localStorage.setItem("pixobooks:qcache:[\"sales\"]", "{}");
    const report = await clearAppCaches();
    expect(report.cacheBuckets).toBe(0);
    expect(report.snapshots).toBe(1);
  });
});

describe("hardRefreshApp", () => {
  it("unregisters the worker, drops its caches, then reloads", async () => {
    const deleted = installCacheStub(["pixobooks-shell-v65"]);
    const unregister = vi.fn(async () => true);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { getRegistrations: async () => [{ unregister }] },
    });
    const reload = vi.fn();

    await hardRefreshApp(reload);

    expect(unregister).toHaveBeenCalledTimes(1);
    expect(deleted).toEqual(["pixobooks-shell-v65"]);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads even when the worker cannot be unregistered", async () => {
    installCacheStub([]);
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistrations: async () => {
          throw new Error("blocked");
        },
      },
    });
    const reload = vi.fn();
    await hardRefreshApp(reload);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
