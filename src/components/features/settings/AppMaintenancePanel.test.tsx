// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import AppMaintenancePanel from "./AppMaintenancePanel";

const mocks = vi.hoisted(() => ({
  clearAppCaches: vi.fn(),
  hardRefreshApp: vi.fn(),
  queueGetAll: vi.fn(),
}));

vi.mock("@/lib/appMaintenance", () => ({
  clearAppCaches: mocks.clearAppCaches,
  hardRefreshApp: mocks.hardRefreshApp,
}));
vi.mock("@/lib/offlineQueue", () => ({
  OfflineQueue: { getAll: mocks.queueGetAll },
}));

function renderPanel() {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <AppMaintenancePanel />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("AppMaintenancePanel", () => {
  it("stays collapsed until the disclosure is opened", () => {
    renderPanel();
    const toggle = screen.getByRole("button", { name: /app maintenance/i });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: /refresh app/i })).toBeNull();

    fireEvent.click(toggle);

    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: /refresh app/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /delete cached data/i })).toBeTruthy();
  });

  it("never clears on the first click: confirms, then reports what was removed", async () => {
    mocks.clearAppCaches.mockResolvedValue({ cacheBuckets: 2, snapshots: 7, localKeys: 1 });
    mocks.queueGetAll.mockResolvedValue([{}, {}]);
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /app maintenance/i }));

    fireEvent.click(screen.getByRole("button", { name: /delete cached data/i }));
    // Inline confirmation, with the queue count promised to survive.
    expect(await screen.findByText(/2 unsynced transactions stay/i)).toBeTruthy();
    expect(mocks.clearAppCaches).not.toHaveBeenCalled();

    // Cancel backs out without clearing.
    fireEvent.click(screen.getByRole("button", { name: /^cancel$/i }));
    expect(screen.queryByRole("button", { name: /yes, delete/i })).toBeNull();
    expect(mocks.clearAppCaches).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /delete cached data/i }));
    fireEvent.click(await screen.findByRole("button", { name: /yes, delete/i }));
    await waitFor(() => expect(mocks.clearAppCaches).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Cached data cleared/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /yes, delete/i })).toBeNull();
  });

  it("runs the hard refresh from its own action", () => {
    mocks.hardRefreshApp.mockResolvedValue(undefined);
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /app maintenance/i }));
    fireEvent.click(screen.getByRole("button", { name: /refresh app/i }));
    expect(mocks.hardRefreshApp).toHaveBeenCalledTimes(1);
  });
});
