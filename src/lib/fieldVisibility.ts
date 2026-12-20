/**
 * Field-level visibility rules for sensitive information.
 *
 * One rule per class of data, consumed by every screen that renders it,
 * so a surface can never disagree with another about who may see what:
 *
 *   • Cost, COGS, profit and margin  -> `reports.viewCosts`
 *     (exposed app-wide as `canViewCosts` from useAuth).
 *   • Supplier contact details and location (never the name) ->
 *     `suppliers.contacts.view`, with `suppliers.manage` as its legacy
 *     umbrella (managing a supplier implies seeing its contacts).
 *   • Payment-channel balances -> `finance.channels.view`
 *     (enforced server-side by payment_channel_balances; see AGENTS.md).
 *
 * Hide, don't zero: a withheld figure renders no cell/line at all or the
 * WITHHELD placeholder - never 0, which would read as real data.
 */
import type { Permission } from "@/types";

export type PermissionCheck = (permission: Permission) => boolean;

/** Placeholder for a withheld value (never a number). */
export const WITHHELD = "•••";

/** Supplier contact details (person, phone, email) and location. */
export function canSeeSupplierContacts(can: PermissionCheck): boolean {
  return can("suppliers.contacts.view") || can("suppliers.manage");
}

/**
 * Free-text search fields for a supplier: hidden contact fields are not
 * matched for users who cannot see them, so search results never leak
 * their existence.
 */
export function supplierSearchFields(
  supplier: {
    contactPerson?: string | null;
    email?: string | null;
    location?: string | null;
  },
  canSeeContacts: boolean,
): string[] {
  const fields = [supplier.contactPerson, supplier.email, supplier.location];
  return (canSeeContacts ? fields : []).filter(
    (v): v is string => typeof v === "string" && v.length > 0,
  );
}
