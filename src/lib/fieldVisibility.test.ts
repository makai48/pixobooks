import { describe, expect, it } from "vitest";
import {
  canSeeSupplierContacts,
  supplierSearchFields,
} from "./fieldVisibility";
import type { Permission } from "@/types";

const checker = (...granted: Permission[]) => (p: Permission) =>
  granted.includes(p);

describe("canSeeSupplierContacts", () => {
  it("requires the contacts grant or the supplier-manage umbrella", () => {
    expect(canSeeSupplierContacts(checker())).toBe(false);
    expect(canSeeSupplierContacts(checker("suppliers.view"))).toBe(false);
    expect(canSeeSupplierContacts(checker("suppliers.contacts.view"))).toBe(true);
    expect(canSeeSupplierContacts(checker("suppliers.manage"))).toBe(true);
  });
});

describe("supplierSearchFields", () => {
  const supplier = {
    contactPerson: "Jane Doe",
    email: "jane@example.com",
    location: "Kampala",
  };

  it("matches contact fields only when they are visible", () => {
    expect(supplierSearchFields(supplier, true)).toEqual([
      "Jane Doe",
      "jane@example.com",
      "Kampala",
    ]);
    // Hidden contacts are not searchable, so results never leak them.
    expect(supplierSearchFields(supplier, false)).toEqual([]);
  });

  it("drops empty fields", () => {
    expect(
      supplierSearchFields({ contactPerson: null, email: "", location: "Entebbe" }, true),
    ).toEqual(["Entebbe"]);
  });
});
