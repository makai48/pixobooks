import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repair = readFileSync(
  path.resolve(
    process.cwd(),
    "supabase/migrations/20261211000003_stock_movement_actor_cast_restore.sql",
  ),
  "utf8",
);

describe("stock movement writer actor contract", () => {
  it("casts the actor to uuid before every stock movement insert", () => {
    expect(repair).toContain("v_actor uuid;");
    expect(repair).toContain("v_actor := case");
    expect(repair).toContain(
      "~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'",
    );
    // The deployed actor_id column is uuid; a raw JSON text expression is the
    // 42804 regression. Only the text audit table may keep the raw value.
    const stockInserts = repair
      .split("insert into public.stock_movements")
      .slice(1)
      .map((chunk) => chunk.slice(0, chunk.indexOf(");")));
    expect(stockInserts.length).toBeGreaterThanOrEqual(3);
    for (const insert of stockInserts) {
      expect(insert).not.toContain("nullif(m->>'actor_id', '')");
    }
  });

  it("keeps the stock-sharing writer instead of reverting it", () => {
    expect(repair).toContain("'uom_transfer'");
    expect(repair).toContain("stock_sharing_mappings");
    expect(repair).toContain("sharing_writer_present");
  });
});
