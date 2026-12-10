import { describe, expect, it } from "vitest";
import { glassFitWidth } from "./glassFit";

function withFakeDocument<T>(fn: () => T): T {
  const original = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ getContext: () => null }),
  };
  try {
    return fn();
  } finally {
    (globalThis as { document?: unknown }).document = original;
  }
}

describe("glassFitWidth", () => {
  it("hugs the longest label, floored at 64px", () => {
    withFakeDocument(() => {
      // Fallback measurement is 7.5px per character when no canvas exists.
      expect(glassFitWidth(["All"])).toBe(64);
      expect(glassFitWidth(["This month"])).toBeGreaterThan(64);
      expect(glassFitWidth(["This month"])).toBeGreaterThan(glassFitWidth(["Today"])!);
    });
  });

  it("adds headroom and chrome to the text width", () => {
    withFakeDocument(() => {
      const base = glassFitWidth(["September 2026"]);
      expect(glassFitWidth(["September 2026"], 0.25)).toBeGreaterThan(base!);
      expect(glassFitWidth(["September 2026"], 0.15, 20)).toBe(base! + 20);
    });
  });

  it("answers identically for a repeated measurement", () => {
    withFakeDocument(() => {
      const options = ["Cash", "Mobile money", "Bank"];
      const first = glassFitWidth(options);
      expect(first).toBeDefined();
      expect(glassFitWidth([...options])).toBe(first);
      expect(glassFitWidth(options, 0.25)).toBeGreaterThan(first!);
    });
  });
});
