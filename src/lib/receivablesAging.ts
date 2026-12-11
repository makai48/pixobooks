/**
 * Accounts-receivable aging.
 *
 * Buckets every unpaid document by how long it is past its due date, the way
 * a statement shows it: not yet due, then 30-day bands. A missing due date
 * counts as current - nothing proves it is late.
 */

export type AgingBucket = "current" | "d1_30" | "d31_60" | "d61_90" | "d90plus";

export type AgingRow = {
  /** Still owed on the document. Zero and negative rows are ignored. */
  amountDue: number;
  dueDate?: string | null;
};

export type AgingTotals = Record<AgingBucket, number> & { total: number };

export const AGING_BUCKETS: { key: AgingBucket; label: string; short: string }[] = [
  { key: "current", label: "Not due", short: "0" },
  { key: "d1_30", label: "1–30 days", short: "30" },
  { key: "d31_60", label: "31–60 days", short: "60" },
  { key: "d61_90", label: "61–90 days", short: "90" },
  { key: "d90plus", label: "90+ days", short: "90+" },
];

const DAY = 86_400_000;

/** Whole days between two `YYYY-MM-DD` dates (b - a), ignoring time of day. */
function daysBetween(a: string, b: string): number {
  const from = Date.parse(`${a}T00:00:00Z`);
  const to = Date.parse(`${b}T00:00:00Z`);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  return Math.round((to - from) / DAY);
}

export function bucketFor(dueDate: string | null | undefined, today: string): AgingBucket {
  if (!dueDate || dueDate >= today) return "current";
  const overdue = daysBetween(dueDate, today);
  if (overdue <= 30) return "d1_30";
  if (overdue <= 60) return "d31_60";
  if (overdue <= 90) return "d61_90";
  return "d90plus";
}

export function agingTotals(rows: AgingRow[], today: string): AgingTotals {
  const totals: AgingTotals = {
    current: 0,
    d1_30: 0,
    d31_60: 0,
    d61_90: 0,
    d90plus: 0,
    total: 0,
  };
  for (const row of rows) {
    if (!(row.amountDue > 0)) continue;
    totals[bucketFor(row.dueDate, today)] += row.amountDue;
    totals.total += row.amountDue;
  }
  for (const key of Object.keys(totals) as (AgingBucket | "total")[]) {
    totals[key] = Math.round((totals[key] + Number.EPSILON) * 100) / 100;
  }
  return totals;
}
