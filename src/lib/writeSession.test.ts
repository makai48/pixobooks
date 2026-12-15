import { describe, expect, it } from "vitest";
import {
  explainWriteError,
  isAnonPrivilegeError,
  isMissingActiveFlagError,
  isMissingRelationError,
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

describe("isMissingActiveFlagError", () => {
  it("recognizes the PGRST204 schema-cache error for is_active", () => {
    expect(
      isMissingActiveFlagError({
        code: "PGRST204",
        message: "Could not find the 'is_active' column of 'items' in the schema cache",
      }),
    ).toBe(true);
  });

  it("recognizes the Postgres 42703 form", () => {
    expect(
      isMissingActiveFlagError({
        code: "42703",
        message: "column items.is_active does not exist",
      }),
    ).toBe(true);
  });

  it("stays false for other columns and unrelated failures", () => {
    expect(
      isMissingActiveFlagError({
        code: "PGRST204",
        message: "Could not find the 'merchant_code' column of 'payment_channels' in the schema cache",
      }),
    ).toBe(false);
    expect(isMissingActiveFlagError(anonPrivilege)).toBe(false);
    expect(isMissingActiveFlagError(new Error("boom"))).toBe(false);
    expect(isMissingActiveFlagError(null)).toBe(false);
  });
});

describe("isMissingRelationError", () => {
  it("recognizes a missing table in PostgREST and Postgres shapes", () => {
    expect(
      isMissingRelationError(
        {
          code: "PGRST205",
          message: "Could not find the table 'public.channel_transfers' in the schema cache",
        },
        "channel_transfers",
      ),
    ).toBe(true);
    expect(
      isMissingRelationError(
        { code: "42P01", message: 'relation "channel_transfers" does not exist' },
        "channel_transfers",
      ),
    ).toBe(true);
  });

  it("stays false for other relations and ordinary failures", () => {
    expect(
      isMissingRelationError(
        {
          code: "PGRST205",
          message: "Could not find the table 'public.items' in the schema cache",
        },
        "channel_transfers",
      ),
    ).toBe(false);
    expect(isMissingRelationError(anonPrivilege, "channel_transfers")).toBe(false);
    expect(isMissingRelationError(new Error("network down"), "channel_transfers")).toBe(false);
    expect(isMissingRelationError(null, "channel_transfers")).toBe(false);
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
