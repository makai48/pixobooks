import { describe, expect, it } from "vitest";
import {
  explainWriteError,
  isAnonPrivilegeError,
  SESSION_EXPIRED_MESSAGE,
} from "./writeSession";

const anonPrivilege = {
  code: "42501",
  message: "permission denied for table expenses",
  details: null,
  hint: "Grant the required privileges to the current role with: GRANT SELECT, INSERT ON public.expenses TO anon;",
};

const authenticatedPrivilege = {
  code: "42501",
  message: "permission denied for table expenses",
  hint: "Grant the required privileges to the current role with: GRANT SELECT, INSERT ON public.expenses TO authenticated;",
};

describe("isAnonPrivilegeError", () => {
  it("recognizes a 42501 whose hint names the anon role", () => {
    expect(isAnonPrivilegeError(anonPrivilege)).toBe(true);
  });

  it("is false for a missing grant on authenticated", () => {
    expect(isAnonPrivilegeError(authenticatedPrivilege)).toBe(false);
  });

  it("is false without a Postgres error shape", () => {
    expect(isAnonPrivilegeError(new Error("boom"))).toBe(false);
    expect(isAnonPrivilegeError(null)).toBe(false);
  });
});

describe("explainWriteError", () => {
  it("turns the anon grant hint into a sign-in instruction", () => {
    const message = explainWriteError(anonPrivilege, { resource: "Expense" }).message;
    expect(message).toBe(SESSION_EXPIRED_MESSAGE);
    expect(message).not.toMatch(/GRANT|anon/i);
  });

  it("accepts a resource-specific session message", () => {
    const message = explainWriteError(anonPrivilege, {
      resource: "Item",
      sessionMessage: "Your session has expired. Sign in again, then save the item.",
    }).message;
    expect(message).toBe("Your session has expired. Sign in again, then save the item.");
  });

  it("reports a missing authenticated grant as an administrator task", () => {
    const message = explainWriteError(authenticatedPrivilege, {
      resource: "Expense",
    }).message;
    expect(message).toMatch(/lacks table write permission/i);
    expect(message).not.toMatch(/TO authenticated/i);
  });

  it("keeps the real detail for ordinary failures", () => {
    const message = explainWriteError(
      { code: "23514", message: "violates check constraint expenses_amount_check" },
      { resource: "Expense" },
    ).message;
    expect(message).toContain("Expense could not be saved");
    expect(message).toContain("expenses_amount_check");
  });

  it("names the action", () => {
    const message = explainWriteError(new Error("network down"), {
      resource: "Expense",
      action: "deleted",
    }).message;
    expect(message).toBe("Expense could not be deleted: network down");
  });
});
