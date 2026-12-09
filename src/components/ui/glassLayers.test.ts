import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) =>
  readFileSync(path.resolve(process.cwd(), file), "utf8");

const zIndexOf = (css: string, selector: string): number => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(css);
  return match ? Number(match[1]) : 0;
};

/**
 * A portal popup is only "on top" if its z-index beats the dialog that hosts
 * it. The UOM conversion dialog (z 95) once hid every GlassSelect menu (z 70),
 * which looked like empty dropdowns. This test pins the layering contract.
 */
describe("dropdown layering", () => {
  it("keeps the select popup above every dialog that can host it", () => {
    const select = read("src/components/ui/GlassSelect.tsx");
    const popupZ = Number(/z-\[(\d+)\]/.exec(select)?.[1] ?? 0);
    expect(popupZ).toBeGreaterThan(0);

    const uom = read("src/components/features/uom/uom-manager.css");
    const settings = read("src/pages/settings.css");

    const dialogLayers = [
      zIndexOf(uom, ".uom-backdrop"),
      zIndexOf(uom, ".uom-dialog-backdrop"),
      zIndexOf(settings, ".st.picker-root"),
    ];
    expect(Math.max(...dialogLayers)).toBeGreaterThan(0);

    for (const layer of dialogLayers) {
      expect(popupZ).toBeGreaterThan(layer);
    }
  });
});
