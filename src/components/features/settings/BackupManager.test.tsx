// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import BackupManager from "./BackupManager";

const mocks = vi.hoisted(() => ({
  listBackups: vi.fn(),
  restoreBackup: vi.fn(),
  deleteBackup: vi.fn(),
  backupAllToStorage: vi.fn(),
  downloadBackup: vi.fn(),
}));

vi.mock("@/hooks/useBusinesses", () => ({ useActiveBusiness: () => "biz-1" }));
vi.mock("@/lib/onboarding", () => ({ markBackupDone: vi.fn() }));
vi.mock("@/lib/import", () => ({
  parseImportFile: vi.fn(async () => ({ categories: { sales: {}, inventory: {} } })),
}));
vi.mock("@/lib/backup", () => ({
  listBackups: mocks.listBackups,
  restoreBackup: mocks.restoreBackup,
  deleteBackup: mocks.deleteBackup,
  backupAllToStorage: mocks.backupAllToStorage,
  downloadBackup: mocks.downloadBackup,
  restorableCategories: () => ["inventory", "sales"],
  categoryRowCount: (_p: unknown, c: string) => (c === "inventory" ? 12 : 4),
}));

const one = {
  name: "pixobooks-full-2026-12-11T09-30-00.json",
  path: "biz-1/pixobooks-full-2026-12-11T09-30-00.json",
  bytes: 2048,
  createdAt: "2026-12-11T09:30:00Z",
};

function renderManager() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <BackupManager />
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe("BackupManager", () => {
  it("lists the business's backups with size and actions", async () => {
    mocks.listBackups.mockResolvedValue([one]);
    renderManager();

    expect(await screen.findByText("Full backup")).toBeTruthy();
    expect(screen.getAllByText(/2.0 KB/).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /download backup/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /delete backup/i })).toBeTruthy();
  });

  it("shows the empty state and creates the first backup", async () => {
    mocks.listBackups.mockResolvedValue([]);
    mocks.backupAllToStorage.mockResolvedValue({ path: "biz-1/x.json", bytes: 100 });
    renderManager();

    expect(await screen.findByText(/No cloud backups yet/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /back up now/i }));
    await waitFor(() => expect(mocks.backupAllToStorage).toHaveBeenCalled());
  });

  it("previews a backup's categories before restoring", async () => {
    mocks.listBackups.mockResolvedValue([one]);
    mocks.downloadBackup.mockResolvedValue(new Blob(["{}"]));
    renderManager();

    fireEvent.click(await screen.findByRole("button", { name: /restore backup/i }));

    expect(await screen.findByText("Restore backup")).toBeTruthy();
    expect(await screen.findByText("Inventory")).toBeTruthy();
    expect(screen.getByText("12 rows")).toBeTruthy();
    expect(screen.getByText(/merges by id/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /restore selected/i })).toBeTruthy();
  });
});
