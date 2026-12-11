import type { PurchaseOrder, Sale } from "@/types";
import { localISODate } from "@/lib/utils";

/**
 * VAT return figures from the documents the shop already has.
 *
 * Output VAT is the tax charged on sales (snapshotted on each sale), input VAT
 * is the tax on purchase orders that were fully received in the period. The
 * two are netted into one payable/credit figure per month, which is what a VAT
 * return asks for. Expenses carry no tax field, so they contribute nothing to
 * input VAT - that is a data limit, not an accounting assumption.
 */

export type VatSummary = {
  outputVat: number;
  inputVat: number;
  /** Positive: payable to the authority. Negative: credit carried forward. */
  net: number;
  /** Net sales before VAT (total - tax). */
  taxableSales: number;
  /** Net purchases before VAT (total - tax). */
  taxablePurchases: number;
  salesCount: number;
  purchasesCount: number;
};

export type VatMonthRow = {
  month: number;
  outputVat: number;
  inputVat: number;
  net: number;
};

const round = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const within = (date: string, from: string, to: string) => date >= from && date <= to;

/** Calendar-month bounds as local ISO dates (inclusive). */
export function monthBounds(year: number, month: number): { from: string; to: string } {
  return {
    from: localISODate(new Date(year, month, 1)),
    to: localISODate(new Date(year, month + 1, 0)),
  };
}

export function vatSummary(
  sales: Sale[],
  purchaseOrders: PurchaseOrder[],
  from: string,
  to: string,
): VatSummary {
  const salesInPeriod = sales.filter(
    (s) => !s.voidedAt && within(localISODate(s.createdAt), from, to),
  );
  // A PO is claimable once it is fully received: its `tax` covers the whole
  // order, so a partial delivery must not claim it yet.
  const purchasesInPeriod = purchaseOrders.filter(
    (p) =>
      p.status === "received" &&
      !!p.receivedAt &&
      within(localISODate(p.receivedAt), from, to),
  );

  const outputVat = round(salesInPeriod.reduce((sum, s) => sum + (s.tax || 0), 0));
  const inputVat = round(purchasesInPeriod.reduce((sum, p) => sum + (p.tax || 0), 0));
  const taxableSales = round(
    salesInPeriod.reduce((sum, s) => sum + ((s.total || 0) - (s.tax || 0)), 0),
  );
  const taxablePurchases = round(
    purchasesInPeriod.reduce((sum, p) => sum + ((p.total || 0) - (p.tax || 0)), 0),
  );

  return {
    outputVat,
    inputVat,
    net: round(outputVat - inputVat),
    taxableSales,
    taxablePurchases,
    salesCount: salesInPeriod.length,
    purchasesCount: purchasesInPeriod.length,
  };
}

/** Twelve rows for a year, so a month can be read in context and totalled. */
export function monthlyVatRows(
  sales: Sale[],
  purchaseOrders: PurchaseOrder[],
  year: number,
): VatMonthRow[] {
  return Array.from({ length: 12 }, (_, month) => {
    const { from, to } = monthBounds(year, month);
    const s = vatSummary(sales, purchaseOrders, from, to);
    return { month, outputVat: s.outputVat, inputVat: s.inputVat, net: s.net };
  });
}
