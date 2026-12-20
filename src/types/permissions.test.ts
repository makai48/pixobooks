import { describe, expect, it } from "vitest";
import { ALL_PERMISSIONS } from "./index";

describe("ALL_PERMISSIONS", () => {
  it("lists every permission key exactly once", () => {
    const keys = ALL_PERMISSIONS.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("never offers a permission that gates nothing", () => {
    // Kept in the Permission type for stored arrays, but not grantable:
    // nothing in the app reads them (realtime is infrastructure, no refund
    // workflow exists, and client rates have no editor).
    const keys = ALL_PERMISSIONS.map((p) => p.key);
    for (const phantom of ["pos.refund", "realtime.view", "clients.rate"]) {
      expect(keys).not.toContain(phantom);
    }
  });

  it("splits view, write and destructive rights where they differ", () => {
    const keys = ALL_PERMISSIONS.map((p) => p.key);
    for (const key of [
      "pos.view", "pos.sell", "pos.discount",
      "customers.view", "customers.manage", "customers.delete",
      "expenses.view", "expenses.manage", "expenses.delete",
      "quotes.view", "quotes.manage", "quotes.delete",
      "stocktake.count", "stocktake.apply",
      "stocksharing.view", "stocksharing.manage",
      "settings.branches", "settings.backups", "settings.import",
    ]) {
      expect(keys).toContain(key);
    }
  });
});
