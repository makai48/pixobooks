import { describe, expect, it } from "vitest";
import { countEmployeeSalesForDay } from "./useAttendance";

const ID = "11111111-1111-1111-1111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";

describe("countEmployeeSalesForDay", () => {
  it("adds name-only rows to the id count without double counting", () => {
    const rows = [
      { cashier_id: ID, cashier_name: "Sheillah K" },
      { cashier_id: OTHER, cashier_name: "Sheillah Kukundakwe" },
      { cashier_id: null, cashier_name: "sheillah kukundakwe" },
      { cashier_id: OTHER, cashier_name: "John K" },
    ];
    // 2 rows stamped with the id are inside `idCount` already; only the two
    // name matches with another/missing id are added.
    expect(countEmployeeSalesForDay(2, rows, ID, "Sheillah Kukundakwe")).toBe(4);
  });

  it("never counts a different person", () => {
    const rows = [{ cashier_id: OTHER, cashier_name: "John K" }];
    expect(countEmployeeSalesForDay(1, rows, ID, "Sheillah Kukundakwe")).toBe(1);
  });

  it("counts rows whose cashier id is missing but whose name matches", () => {
    const rows = [
      { cashier_id: null, cashier_name: "  SHEILLAH   KUKUNDAKWE " },
      { cashier_id: null, cashier_name: "" },
    ];
    expect(countEmployeeSalesForDay(0, rows, ID, "Sheillah Kukundakwe")).toBe(1);
  });
});
