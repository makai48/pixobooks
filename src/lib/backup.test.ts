import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const storage = {
    list: vi.fn(),
    download: vi.fn(),
    remove: vi.fn(),
    upload: vi.fn(),
  };
  return {
    storage,
    businessId: "biz-1" as string | null,
    importData: vi.fn(),
    payload: { categories: {} } as Record<string, unknown>,
  };
});

vi.mock("@/lib/supabase", () => ({
  supabase: { storage: { from: () => mocks.storage } },
}));
vi.mock("@/lib/tenant", () => ({ currentBusinessId: () => mocks.businessId }));
vi.mock("@/lib/export", () => ({
  EXPORT_CATEGORIES: [{ key: "sales" }, { key: "inventory" }],
  buildExport: vi.fn(async () => ({ rows: [] })),
}));
vi.mock("@/lib/import", () => ({
  parseImportFile: vi.fn(async () => mocks.payload),
  countImportRows: (p: { categories?: Record<string, unknown> }, c: string) =>
    p.categories?.[c] ? 3 : 0,
  importData: mocks.importData,
}));

const {
  listBackups,
  deleteBackup,
  downloadBackup,
  restoreBackup,
  restorableCategories,
  RESTORE_ORDER,
} = await import("./backup");

beforeEach(() => {
  mocks.businessId = "biz-1";
  mocks.storage.list.mockReset();
  mocks.storage.download.mockReset();
  mocks.storage.remove.mockReset();
  mocks.importData.mockReset();
});

describe("listBackups", () => {
  it("scopes to the business folder, keeps JSON, newest first", async () => {
    mocks.storage.list.mockResolvedValue({
      data: [
        { name: "pixobooks-full-a.json", created_at: "2026-12-10T10:00:00Z", metadata: { size: 100 } },
        { name: "pixobooks-full-b.json", created_at: "2026-12-11T10:00:00Z", metadata: { size: 200 } },
        { name: "notes.txt", created_at: "2026-12-11T11:00:00Z", metadata: { size: 10 } },
      ],
      error: null,
    });

    const list = await listBackups();

    expect(mocks.storage.list).toHaveBeenCalledWith("biz-1", expect.objectContaining({ limit: 200 }));
    expect(list.map((b) => b.name)).toEqual(["pixobooks-full-b.json", "pixobooks-full-a.json"]);
    expect(list[0]).toMatchObject({ path: "biz-1/pixobooks-full-b.json", bytes: 200 });
  });

  it("returns nothing without an active business and surfaces a storage error", async () => {
    mocks.businessId = null;
    expect(await listBackups()).toEqual([]);
    expect(mocks.storage.list).not.toHaveBeenCalled();

    mocks.businessId = "biz-1";
    mocks.storage.list.mockResolvedValue({ data: null, error: { message: "denied" } });
    await expect(listBackups()).rejects.toThrow(/denied/);
  });
});

describe("download and delete", () => {
  it("downloads the object by its full path", async () => {
    const blob = new Blob(["{}"]);
    mocks.storage.download.mockResolvedValue({ data: blob, error: null });
    expect(await downloadBackup("biz-1/x.json")).toBe(blob);
    expect(mocks.storage.download).toHaveBeenCalledWith("biz-1/x.json");
  });

  it("refuses to report success when Storage returns an error", async () => {
    mocks.storage.download.mockResolvedValue({ data: null, error: { message: "missing" } });
    await expect(downloadBackup("biz-1/x.json")).rejects.toThrow(/missing/);

    mocks.storage.remove.mockResolvedValue({ error: { message: "denied" } });
    await expect(deleteBackup("biz-1/x.json")).rejects.toThrow(/denied/);
  });

  it("deletes exactly the given object", async () => {
    mocks.storage.remove.mockResolvedValue({ error: null });
    await deleteBackup("biz-1/x.json");
    expect(mocks.storage.remove).toHaveBeenCalledWith(["biz-1/x.json"]);
  });
});

describe("restore", () => {
  it("restores in dependency order and aggregates the report", async () => {
    mocks.payload = { categories: { sales: {}, inventory: {} } };
    mocks.importData.mockImplementation(async (category: string) => ({
      category,
      results: [],
      totalInserted: category === "inventory" ? 2 : 1,
      totalUpdated: 0,
      totalErrors: 0,
      totalWarnings: 0,
    }));

    const report = await restoreBackup({
      file: new File(["{}"], "backup.json", { type: "application/json" }),
      categories: ["sales", "inventory"],
    });

    expect(mocks.importData.mock.calls.map((c) => c[0])).toEqual(["inventory", "sales"]);
    expect(report.inserted).toBe(3);
    expect(report.errors).toBe(0);
  });

  it("keeps going after one category fails and records the reason", async () => {
    mocks.payload = { categories: { sales: {}, inventory: {} } };
    mocks.importData.mockImplementation(async (category: string) => {
      if (category === "inventory") throw { message: "permission denied", code: "42501" };
      return {
        category,
        results: [],
        totalInserted: 1,
        totalUpdated: 0,
        totalErrors: 0,
        totalWarnings: 0,
      };
    });

    const report = await restoreBackup({
      file: new File(["{}"], "backup.json", { type: "application/json" }),
      categories: ["sales", "inventory"],
    });

    expect(report.errors).toBe(1);
    expect(report.inserted).toBe(1);
    expect(report.results[0].result.results[0].errors[0]).toMatch(/permission denied/);
  });

  it("lists only restorable categories and never double-counts receipts", () => {
    mocks.payload = { categories: { sales: {}, statistics: {} } };
    expect(restorableCategories(mocks.payload as never)).toEqual(["sales"]);
    expect(RESTORE_ORDER).not.toContain("receipts");
    expect(RESTORE_ORDER).not.toContain("statistics");
    expect(RESTORE_ORDER.indexOf("inventory")).toBeLessThan(RESTORE_ORDER.indexOf("sales"));
  });
});
