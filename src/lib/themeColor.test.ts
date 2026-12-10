import { describe, expect, it } from "vitest";
import { themeColor } from "./themeColor";

describe("themeColor", () => {
  it("falls back when there is no document (node tests)", () => {
    expect(themeColor("--reg-magenta", "#c2185b")).toBe("#c2185b");
  });
});
