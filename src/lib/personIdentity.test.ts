import { afterEach, describe, expect, it } from "vitest";
import {
  buildPersonDirectory,
  personLabel,
  setActivePersonDirectory,
  samePerson,
  type PersonRecord,
} from "@/lib/personIdentity";
import { mapAttendance, mapExpense, mapSale } from "@/lib/mappers";

const sheillah: PersonRecord = {
  id: "id-sheillah",
  name: "Sheillah Kukundakwe",
  fullName: "Sheillah Kukundakwe",
  email: "sheillahkukunda21@gmail.com",
};

const sharon: PersonRecord = {
  id: "id-sharon",
  name: "Sharon Batamuliza",
  fullName: "Sharon Batamuliza",
  email: "me.sharon03@gmail.com",
};

describe("person identity", () => {
  it("collapses the short name, the full name and the email to one person", () => {
    const dir = buildPersonDirectory([sheillah, sharon]);
    const variants = [
      "Sheillah Kukundakwe",
      "Sheillah K",
      "sheillah k.",
      "  SHEILLAH   KUKUNDAKWE ",
      "sheillahkukunda21@gmail.com",
      "sheillahkukunda21",
    ];
    const keys = new Set(variants.map((v) => dir.key(v)));
    expect(keys.size).toBe(1);
    expect([...keys][0]).toBe("id:id-sheillah");
  });

  it("labels every variant with the register's current name", () => {
    const dir = buildPersonDirectory([sheillah, sharon]);
    for (const v of ["Sheillah K", "sheillahkukunda21@gmail.com"]) {
      expect(dir.name(v)).toBe("Sheillah Kukundakwe");
    }
  });

  it("follows a rename in the register", () => {
    const dir = buildPersonDirectory([{ ...sheillah, name: "Sheillah K." }]);
    expect(dir.name("Sheillah Kukundakwe")).toBe("Sheillah K.");
  });

  it("never merges two people who share a first name and initial", () => {
    const dir = buildPersonDirectory([
      { id: "a", name: "John Kamau", email: "john.k@example.com" },
      { id: "b", name: "John Kato", email: "john.kato@example.com" },
    ]);
    expect(dir.key("John K")).not.toBe("id:a");
    expect(dir.key("John K")).not.toBe("id:b");
    expect(dir.key("John Kamau")).toBe("id:a");
    expect(dir.key("John Kato")).toBe("id:b");
  });

  it("treats an exact spelling shared by two people as ambiguous", () => {
    const dir = buildPersonDirectory([
      { id: "a", name: "Alex Doe" },
      { id: "b", name: "Alex Doe" },
    ]);
    expect(dir.key("Alex Doe")).toBe("name:alex doe");
  });

  it("prefers a known id over a misleading name", () => {
    const dir = buildPersonDirectory([sheillah, sharon]);
    expect(dir.key("Sharon", "id-sheillah")).toBe("id:id-sheillah");
  });

  it("does not merge different people", () => {
    const dir = buildPersonDirectory([sheillah, sharon]);
    expect(dir.key("Sheillah K")).not.toBe(dir.key("Sharon B"));
    expect(dir.same("Sheillah K", "Sharon Batamuliza")).toBe(false);
  });

  it("keeps an unregistered name's spelling and groups its variants", () => {
    const dir = buildPersonDirectory([sheillah]);
    expect(dir.name("  Walk-in   Customer ")).toBe("Walk-in Customer");
    expect(dir.key("Walk-in Customer")).toBe(dir.key("walk-in  customer"));
    expect(dir.known(dir.key("Walk-in Customer"))).toBe(false);
  });

  it("is empty-safe", () => {
    const dir = buildPersonDirectory([]);
    expect(dir.key("")).toBe("name:unknown");
    expect(dir.key(null)).toBe("name:unknown");
    expect(dir.same("", "")).toBe(false);
    expect(dir.known("id:missing")).toBe(false);
  });
});

describe("active person directory", () => {
  afterEach(() => setActivePersonDirectory([]));

  it("is used by the module-level helpers", () => {
    setActivePersonDirectory([sheillah]);
    expect(samePerson("Sheillah K", "sheillahkukunda21@gmail.com")).toBe(true);
    expect(personLabel("sheillahkukunda21@gmail.com")).toBe("Sheillah Kukundakwe");
  });

  it("falls back to conservative text matching without a register", () => {
    setActivePersonDirectory([]);
    expect(samePerson("Sheillah K", "Sheillah Kukundakwe")).toBe(false);
    expect(samePerson("Sheillah  K", "sheillah k")).toBe(true);
  });

  it("ignores a non-array source", () => {
    setActivePersonDirectory([sheillah]);
    setActivePersonDirectory(undefined);
    expect(personLabel("sheillahkukunda21@gmail.com")).toBe("Sheillah Kukundakwe");
  });
});

describe("row mapping uses the identity directory", () => {
  afterEach(() => setActivePersonDirectory([]));

  const saleRow = (id: string, cashierId: string | null, cashierName: string) => ({
    id,
    number: id.toUpperCase(),
    created_at: "2026-12-01T10:00:00Z",
    cashier_id: cashierId,
    cashier_name: cashierName,
    lines: [],
    subtotal: 10,
    total: 12,
    profit: 2,
  });

  it("shows every cashier spelling as the same person", () => {
    setActivePersonDirectory([sheillah]);
    const rows = [
      saleRow("s1", "id-sheillah", "Sheillah Kukundakwe"),
      saleRow("s2", null, "Sheillah K"),
      saleRow("s3", null, "sheillahkukunda21@gmail.com"),
      saleRow("s4", null, "  SHEILLAH   K  "),
    ].map(mapSale);
    expect(new Set(rows.map((r) => r.cashierName))).toEqual(
      new Set(["Sheillah Kukundakwe"])
    );
  });

  it("keeps the snapshot when the person is not in the register", () => {
    setActivePersonDirectory([sheillah]);
    const sale = mapSale(saleRow("s5", null, "Walk-in Customer"));
    expect(sale.cashierName).toBe("Walk-in Customer");
  });

  it("does not merge two different people", () => {
    setActivePersonDirectory([sheillah, sharon]);
    const rows = [
      saleRow("s6", null, "Sheillah K"),
      saleRow("s7", null, "Sharon B"),
    ].map(mapSale);
    expect(rows[0].cashierName).not.toBe(rows[1].cashierName);
  });

  it("resolves the attendance and expense snapshots too", () => {
    setActivePersonDirectory([sheillah]);
    expect(
      mapAttendance({ id: "a1", employee_id: "id-sheillah", employee_name: "Sheillah K", date: "2026-12-01" })
        .employeeName
    ).toBe("Sheillah Kukundakwe");
    expect(
      mapExpense({ id: "e1", created_by: "id-sheillah", created_by_name: "sheillahkukunda21@gmail.com", amount: 5 })
        .createdByName
    ).toBe("Sheillah Kukundakwe");
  });
});
