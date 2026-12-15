import { describe, expect, it } from "vitest";
import { ALL_PERMISSIONS } from "./index";

describe("ALL_PERMISSIONS", () => {
  it("lists every permission key exactly once", () => {
    const keys = ALL_PERMISSIONS.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
